"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { once } = require("node:events");
const fs = require("node:fs");
const { createServer } = require("node:http");
const path = require("node:path");
const vm = require("node:vm");

const window = {};
const ui = path.join(__dirname, "../../dist/ui.js");
vm.runInNewContext(fs.readFileSync(ui, "utf8"), { window, document: {} }, { filename: ui });
const { splitMathTail, splitDisplayMath } = window.PipkinUI;

function check(done, pending = "") {
  const result = splitMathTail(done + pending);
  assert.deepEqual({ ...result }, { done, pending });
}

test("complete inline and display maths stay in the rendered prefix", () => {
  check(String.raw`Inline $x=1$ and \(y=2\). Display $$z=3$$.`);
  check("Done.\n$$\nx=1\n$$\n\\[\ny=2\n\\]");
  check("$5$ and $6$");
});

test("an unfinished dollar span is held only on the last line", () => {
  check("Earlier $x=1$. Then ", String.raw`$[\text{OH}^-] =`);
  check("Earlier.\n", "$2+2");
  check("Earlier.\n", "$0.182 +");
  check("", "$x$and");
  check("", "$x$2");
  check("", "$x $");
  check("Earlier $x\nLater text");
  check("Leave $ x alone");
  check("Keep a$x");
});

test("space-padded TeX like $ \\vec{r} $ counts as maths", () => {
  check(String.raw`and $ \vec{r} $ is 90°, so $ \sin(90^\circ) = 1 $.`);
  check("so the angle between ", String.raw`$ \vec{F_`);
  check("costs $ 5 and $ 10");
});

test("unfinished display blocks can extend across lines and blank lines", () => {
  check("First $x$.\n\n  ", "$$\nx = 1 +\n\n2");
  check("First.\r\n", "\\[\r\nx = 1 +\r\n2");
  check("Display ", "$$x=1");
  check("$$x=1$$\n", "$$\ny=");
  check("  $$x=1$$ and then\n", "$$\ny=");
});

test("unfinished TeX delimiters are held on the last line", () => {
  check("So ", String.raw`\(x =`);
  check("Then ", String.raw`\[y =`);
});

test("prices and escaped dollars stay visible", () => {
  check("costs $5 and $6");
  check("costs $1,250.00.");
  check("For $5, solve ", "$x+");
  check(String.raw`The label says \$x.`);
  check(String.raw`The label says \$x. Then `, "$y=");
});

test("math openers in code spans and fences stay visible", () => {
  check("Use `$x` and ``" + String.raw`\[y` + "``.");
  check("Use `$x`, then solve ", "$y=");
  check("~~~js\nconst cost = '$5';\n$$");
  check("```text\n$x\n```\n", "$y=");
});

test("served ui.js exposes the streaming math helper as a classic script", async (t) => {
  const server = createServer((request, response) => {
    assert.equal(request.url, "/ui.js");
    response.writeHead(200, { "Content-Type": "text/javascript" });
    response.end(fs.readFileSync(ui));
  });
  t.after(() => server.close());
  server.listen(0, "127.0.0.1");
  try {
    await once(server, "listening");
  } catch (error) {
    if (error.code !== "EPERM" && error.code !== "EACCES") throw error;
    t.skip("Loopback bind blocked: " + error.code);
    return;
  }

  const response = await fetch("http://127.0.0.1:" + server.address().port + "/ui.js");
  assert.equal(response.status, 200);
  const servedWindow = {};
  vm.runInNewContext(await response.text(), { window: servedWindow, document: {} });
  assert.deepEqual({ ...servedWindow.PipkinUI.splitMathTail("Then $x=") }, { done: "Then ", pending: "$x=" });
});

test("split display maths keeps \\quad and commas, so rejoined pieces stay apart", () => {
  const pieces = splitDisplayMath(String.raw`x=1\quad 2y=3\quad z=4`);
  assert.deepEqual([...pieces], [String.raw`x=1\quad`, String.raw`2y=3\quad`, "z=4"]);
  // Rejoining two pieces on one row (as packMath does) must not read "x=12y=3".
  assert.equal(pieces[0] + " " + pieces[1], String.raw`x=1\quad 2y=3\quad`);
  const arrows = splitDisplayMath(String.raw`a=1 \quad \Rightarrow \quad b=2`);
  assert.deepEqual([...arrows], ["a=1", String.raw`\Rightarrow b=2`]);
});
