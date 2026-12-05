import json
import unittest

import agent


# What llama3.2:3b wrote in a real Agent run: steps as a JSON string, a repeated envelope, one brace missing.
BROKEN_PLAN = (
    '{"name": "update_plan", "parameters": {"steps": "[{\\"text\\": \\"Research alternative services\\", '
    '\\"status\\": \\"pending\\"}, {\\"text\\": \\"Explain the risks\\", \\"status\\": \\"pending\\"}]", '
    '"parameters": {"steps": "[\\"Research alternative services\\", \\"Explain the risks\\"]"}}'
)


class TextToolRecoveryTest(unittest.TestCase):
    def test_unbalanced_plan_from_small_model_is_recovered(self):
        calls, rest = agent.extract_text_tool_calls(BROKEN_PLAN, {"update_plan", "list_files"})
        self.assertEqual(rest, "")
        self.assertEqual(len(calls), 1)
        args = calls[0]["function"]["arguments"]
        self.assertEqual(set(args), {"steps"})
        self.assertEqual(json.loads(args["steps"])[0]["text"], "Research alternative services")

    def test_balance_only_closes_what_is_open(self):
        self.assertEqual(agent._balance_json('{"a": "}"'), '{"a": "}"}')
        self.assertIsNone(agent._balance_json('{"a": 1}}'))
        self.assertIsNone(agent._balance_json('{"a": "open'))
        self.assertIsNone(agent._balance_json('{"a": 1}'))

    def test_detects_tool_envelopes_only_for_this_runs_tools(self):
        names = {"update_plan", "read_file"}
        self.assertTrue(agent.looks_like_tool_call(BROKEN_PLAN, names))
        self.assertTrue(agent.looks_like_tool_call('<tool_call>{"name": "read_file", "arguments": {', names))
        self.assertTrue(agent.looks_like_tool_call('{"function": {"name": "read_file"', names))
        self.assertFalse(agent.looks_like_tool_call('{"name": "Alice", "role": "student"}', names))
        self.assertFalse(agent.looks_like_tool_call("Here is the plan: update_plan", names))


if __name__ == "__main__":
    unittest.main()


class MalformedCallRunTest(unittest.TestCase):
    def _run(self, replies):
        from pathlib import Path
        from tempfile import TemporaryDirectory
        sent, notices, results = [], [], []
        replies = iter(replies)

        def model(convo, *_rest, **_kw):
            sent.append(list(convo))
            return next(replies)

        def emit(kind, **data):
            if kind == "notice":
                notices.append(data.get("text", ""))
            if kind == "result":
                results.append(data.get("text", ""))

        with TemporaryDirectory() as directory:
            work = agent.Agent(model, emit, lambda: None, lambda *_: True,
                               workspace=agent.Workspace(Path(directory)), mode="auto", web=False)
            work.run("System", [], "Which ad blocker would you recommend?")
        return (results[-1] if results else ""), sent, notices

    def test_unreadable_call_is_retried_once_then_answered(self):
        garbled = '{"name": "update_plan", "parameters": {"steps": [{"text": "x'
        result, sent, notices = self._run([{"content": garbled}, {"content": "uBlock Origin in a browser."}])
        text = result if isinstance(result, str) else json.dumps(result)
        self.assertIn("uBlock Origin", text)
        self.assertNotIn('"update_plan"', text)
        self.assertTrue(any("tool call as text" in n for n in notices))

    def test_raw_json_is_never_shown_as_the_answer(self):
        garbled = '{"name": "update_plan", "parameters": {"steps": [{"text": "x'
        result, _sent, _notices = self._run([{"content": garbled}, {"content": garbled}])
        text = result if isinstance(result, str) else json.dumps(result)
        self.assertNotIn('"update_plan"', text)
        self.assertIn("malformed tool call", text)


class ToolCatalogAnswerTest(unittest.TestCase):
    def test_json_followed_by_prose_is_an_answer_not_a_broken_call(self):
        import agent
        names = {"read_file"}
        catalog = '{"name": "read_file", "description": "Reads a file"}\n\nThis tool reads a file from your workspace.'
        self.assertFalse(agent.looks_like_tool_call(catalog, names))
        self.assertTrue(agent.looks_like_tool_call('{"name": "read_file", "arguments": {"path": "a.py"', names))

