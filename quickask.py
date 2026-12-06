"""Private screenshot threads and Ollama residency for Quick Ask."""

from dataclasses import dataclass, field
import http.client
import json
from pathlib import Path
import re
import shutil
from socket import SHUT_RDWR
import tempfile
from threading import Condition, Event, Thread
import time
from uuid import uuid4

QUICK_ASK_SYSTEM = (
    'You are Pipkin Quick Ask. The user selected part of their screen and attached it as an image. Answer in the '
    "user's language, in Markdown that reads well in a small card. For a problem, work it out first as a short "
    'numbered list: each item starts with a bold step name, then its working in a line or two. Then end with one '
    'line that starts with **Answer:** and gives the result. For anything else, answer directly in a few '
    'sentences or a short list. Keep short expressions inline with $…$ (no spaces just inside the dollars); use '
    '$$…$$ only for a key equation, and keep it short. No headings, introduction or closing summary. When asked '
    'for text, reproduce it exactly. If something is unreadable, say so instead of guessing.'
)
# Brief mode: added to the system prompt when the user turns on Brief in the card.
QUICK_ASK_BRIEF = (
    ' Brief mode is on: about 60 words at most. For a problem, give at most three one-line steps with only the '
    'key equation, then the **Answer:** line. For anything else, one or two plain sentences.'
)
DEFAULT_QUESTION = "What is this? Explain it briefly. If it is a problem or question, solve it."
THREAD_CAP = 200
# Context for a Quick Ask reply. The image and prompt take ~1–2k tokens; a model that thinks can spend several
# thousand more before answering, so it gets a bigger window (4096 cut answers off mid-sentence).
CONTEXT = 8192
THINKING_CONTEXT = 16384
ID = re.compile(r"[0-9a-f]{32}")
OLLAMA_ERRORS = (OSError, http.client.HTTPException, ValueError, KeyError, TypeError, AttributeError, RecursionError)


def now_ms():
    return time.time_ns() // 1_000_000


def collapse(text):
    return " ".join(text.split())


def title(text, limit):
    text = collapse(text)
    return text if len(text) <= limit else text[:limit - 1].rstrip() + "…"


class Store:
    """Each thread publishes its JPEGs and metadata in a private directory."""

    def __init__(self, root: Path):
        self.root = Path(root)

    def create(self, image, thumb, width, height, model, write):
        thread_id = uuid4().hex
        now = now_ms()
        thread = dict(id=thread_id, created=now, updated=now, model=model, title="Quick Ask",
                      width=width, height=height, messages=[])
        self.root.mkdir(parents=True, exist_ok=True, mode=0o700)
        folder = Path(tempfile.mkdtemp(prefix=".capture-", dir=self.root))
        try:
            write(folder / "image.jpg", image)
            write(folder / "thumb.jpg", thumb)
            self._write(folder, thread, write)
            folder.rename(self.root / thread_id)
        finally:
            if folder.exists():
                shutil.rmtree(folder)
        return thread

    def _write(self, folder, thread, write):
        write(folder / "thread.json", json.dumps(thread).encode())

    def save(self, thread, write):
        self._write(self.root / thread["id"], thread, write)

    def get(self, thread_id):
        if not ID.fullmatch(thread_id):
            return None
        try:
            thread = json.loads((self.root / thread_id / "thread.json").read_text(encoding="utf-8"))
            if not isinstance(thread, dict) or thread.get("id") != thread_id:
                return None
            if any(type(thread.get(key)) is not int for key in ("created", "updated", "width", "height")):
                return None
            if not all(isinstance(thread.get(key), str) for key in ("model", "title")):
                return None
            messages = thread.get("messages")
            if not isinstance(messages, list) or not all(self._valid_message(item) for item in messages):
                return None
            return thread
        except (OSError, ValueError, RecursionError):
            return None

    @staticmethod
    def _valid_message(item):
        if (not isinstance(item, dict) or not isinstance(item.get("content"), str)
                or type(item.get("ts")) is not int):
            return False
        if item.get("role") == "user":
            return type(item.get("auto")) is bool
        return (item.get("role") == "assistant" and type(item.get("stopped")) is bool
                and isinstance(item.get("model"), str) and isinstance(item.get("thinking", ""), str))

    def image(self, thread_id, thumbnail=False):
        if self.get(thread_id) is None:
            return None
        try:
            return (self.root / thread_id / ("thumb.jpg" if thumbnail else "image.jpg")).read_bytes()
        except OSError:
            return None

    def history(self):
        try:
            folders = list(self.root.iterdir())
        except FileNotFoundError:
            return []
        threads = [thread for folder in folders if (thread := self.get(folder.name)) is not None]
        threads.sort(key=lambda thread: (thread["updated"], thread["created"], thread["id"]), reverse=True)
        items = []
        for thread in threads:
            item = {key: thread[key] for key in ("id", "title", "model", "created", "updated")}
            item["turns"] = sum(message["role"] == "user" for message in thread["messages"])
            last = next((message["content"] for message in reversed(thread["messages"])
                         if message["role"] == "assistant"), "")
            item["preview"] = collapse(last)[:140]
            items.append(item)
        return items

    def delete(self, thread_id):
        if ID.fullmatch(thread_id):
            shutil.rmtree(self.root / thread_id)

    def prune(self, protected):
        items = self.history()
        excess = len(items) - THREAD_CAP
        for item in reversed(items):
            if excess <= 0:
                break
            if item["id"] not in protected:
                self.delete(item["id"])
                excess -= 1
                yield item["id"]


@dataclass
class Generation:
    model: str
    generation_id: int
    stopped: Event = field(default_factory=Event)
    connection: object = None
    socket: object = None

    def interrupt(self):
        self.stopped.set()
        if self.socket is not None:
            try:
                self.socket.shutdown(SHUT_RDWR)
            except OSError:
                pass
        elif self.connection is not None:
            self.connection.close()


class Residency:
    """Coordinates Quick Ask streams, unloads, and their server holds.

    The lock guards only this object's state. Ollama is never called while it is held, so a slow unload can't
    block /stop or another thread. Before each unload the model's owners are checked again: an open thread, a
    running reply, or the main chat keeps it loaded."""

    RECHECK_DELAYS = (2, 5, 10, 20)  # After a cancelled load Ollama may finish loading a moment later.

    def __init__(self, running_models, set_residency, main_in_use, hold, release, *, recheck_delays=None):
        self.lock = Condition()
        self.running_models = running_models
        self.set_residency = set_residency
        self.main_in_use = main_in_use
        self.hold = hold
        self.release = release
        self.recheck_delays = self.RECHECK_DELAYS if recheck_delays is None else tuple(recheck_delays)
        self.open_threads = {}
        self.active = {}
        self.pending = {}
        self.used = {}
        self.interrupted = {}  # model key -> monotonic time a reply on it was stopped
        self.rechecking = set()
        self.discard = set()
        self.closes = {}  # thread id -> times closed; an ask that sees this change gives up
        self.stops = {}  # thread id -> times Stop was pressed; an ask still checking models gives up when this changes
        self.generation_id = 0
        self.shutting_down = False

    def open(self, thread_id, model):
        with self.lock:
            if thread_id not in self.open_threads:
                self.hold()
            self.open_threads[thread_id] = model

    def start(self, thread_id, model, previous):
        with self.lock:
            used = self.used.setdefault(thread_id, {})
            used[model.casefold()] = model
            self.open(thread_id, model)
            self.generation_id += 1
            generation = Generation(model, self.generation_id)
            self.active[thread_id] = generation
            self.interrupted.pop(model.casefold(), None)
            previous_key = previous.casefold()
            switched = previous_key != model.casefold() and (previous_key in used or previous_key in self.pending)
            return generation, previous if switched else None

    def attach(self, thread_id, generation, connection):
        with self.lock:
            current = self.active.get(thread_id)
            if current is None or current.generation_id != generation.generation_id:
                connection.close()
                return False
            generation.connection = connection
            if connection.sock is not None:
                generation.socket = connection.sock
            if generation.stopped.is_set():
                generation.interrupt()
                return False
            return True

    def stop(self, thread_id, generation=None):
        with self.lock:
            active = self.active.get(thread_id)
            if active is None or (generation is not None and active is not generation) or active.stopped.is_set():
                return False
            active.interrupt()
            return True

    def in_use(self, model):
        """True while an open Quick Ask thread or a running reply uses this model."""
        key = model.casefold()
        with self.lock:
            return (any(name.casefold() == key for name in self.open_threads.values())
                    or any(run.model.casefold() == key for run in self.active.values()))

    def _owner(self, model, record=True):
        """Why the model must stay loaded, or None. With record, notes a deferred unload for Quick Ask owners."""
        key = model.casefold()
        if self.main_in_use(model):
            return "in_use_by_main"
        if any(name.casefold() == key for name in self.open_threads.values()):
            if record:
                self.pending[key] = model
            return "in_use_by_other"
        if any(run.model.casefold() == key for run in self.active.values()):
            if record:
                self.pending[key] = model
            return "pending"
        return None

    def unload(self, model):
        """Unload a model Quick Ask used, unless something still owns it. Never call with the lock held."""
        key = model.casefold()
        with self.lock:
            self.pending.pop(key, None)
            owner = self._owner(model)
            if owner:
                return owner
        try:
            loaded = any(item["name"].casefold() == key for item in self.running_models())
        except OLLAMA_ERRORS:
            return "ollama_error"
        with self.lock:
            # Ownership can change while Ollama answers; check again right before unloading.
            owner = self._owner(model)
            if owner:
                return owner
            if not loaded:
                stopped = self.interrupted.get(key)
                if stopped is not None and time.monotonic() - stopped < 60 and key not in self.rechecking:
                    self.rechecking.add(key)
                    Thread(target=self._recheck, args=(model,), daemon=True, name="quick-ask-unload").start()
                return "not_loaded"
        try:
            if self.set_residency(0, model, CONTEXT):
                return "unloaded"
        except OLLAMA_ERRORS:
            pass
        return "ollama_error"

    def _recheck(self, model):
        """A load was cancelled before Ollama listed the model. Look again a few times and unload it if it
        appears with no owner."""
        key = model.casefold()
        try:
            for delay in self.recheck_delays:
                time.sleep(delay)
                with self.lock:
                    # Read-only: a newer owner's deferred unload belongs to that owner, not to this job.
                    if self.shutting_down or self._owner(model, record=False) or key not in self.interrupted:
                        return
                try:
                    loaded = any(item["name"].casefold() == key for item in self.running_models())
                except OLLAMA_ERRORS:
                    continue
                if loaded:
                    with self.lock:
                        if self._owner(model, record=False):
                            return
                        self.interrupted.pop(key, None)
                    try:
                        self.set_residency(0, model, CONTEXT)
                    except OLLAMA_ERRORS:
                        pass
                    return
        finally:
            with self.lock:
                self.rechecking.discard(key)

    def finish(self, thread_id, generation):
        """A reply ended. Never call with the lock held: a deferred unload may run."""
        with self.lock:
            current = self.active.get(thread_id)
            if current is None or current.generation_id != generation.generation_id:
                return
            del self.active[thread_id]
            key = generation.model.casefold()
            if generation.stopped.is_set():
                self.interrupted[key] = time.monotonic()
            model = self.pending.pop(key, None)
            self.lock.notify_all()
        if model is not None:
            self.unload(model)

    def close(self, thread_id, primary=None):
        """Close a thread and unload the models it used. Never call with the lock held."""
        with self.lock:
            model = self.open_threads.pop(thread_id, None)
            self.closes[thread_id] = self.closes.get(thread_id, 0) + 1
            self.stop(thread_id)
            used = dict(self.used.get(thread_id, {}))
            if model is not None and model.casefold() in self.pending:
                used[model.casefold()] = model
        try:
            results = {key: self.unload(name) for key, name in used.items()}
            return results.get((primary or model or "").casefold(), "not_loaded")
        finally:
            if model is not None:
                self.release()  # After the unloads, so the server can't shut down in the middle of one.

    def close_all(self, *, shutdown=False):
        with self.lock:
            if shutdown:
                self.shutting_down = True
            threads = tuple(self.open_threads)
        for thread_id in threads:
            self.close(thread_id)
        if shutdown:
            with self.lock:
                self.lock.wait_for(lambda: not self.active, timeout=5)
        return len(threads)
