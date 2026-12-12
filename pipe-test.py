"""python3 pipe-test.py [--offline | --local]"""
import argparse
import json
import os
from pathlib import Path
import subprocess
import tempfile
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

root = Path(__file__).resolve().parent
parser = argparse.ArgumentParser()
mode = parser.add_mutually_exclusive_group()
mode.add_argument("--offline", action="store_true")
mode.add_argument("--local", action="store_true")
options = parser.parse_args()
offline = options.offline
calls = []


class Model(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_POST(self):
        data = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        system, prompt = [m["content"] for m in data["messages"]]
        calls.append(prompt)
        if "JSON-массив" in system:
            answer = json.dumps([dict(title="Calculator", details="add, mul"),
                                 dict(title="Tests", details="check calculator")])
        elif "Ответ строго" in system:
            answer = "FIX: missing mul" if "missing function" in prompt else "OK"
        elif "Сопоставь" in system:
            if '"current":"s2.js"' in prompt:
                answer = "import {add,mul} from './s1.js'; import assert from 'node:assert/strict'; assert.equal(add(2,3),5); assert.equal(mul(2,3),6);"
            elif "must reject a string" in prompt:
                answer = """
                    function check(a,b) {
                        if (typeof a !== 'number' || typeof b !== 'number') throw new TypeError();
                    }
                    export function add(a,b) { check(a,b); return a+b; }
                    export function mul(a,b) { check(a,b); return a*b; }
                """
            elif "SyntaxError" in prompt:
                answer = "export const add=(a,b)=>a+b, mul=(a,b)=>a*b;"
            elif "previous_output_rejected: FIX: missing mul" in prompt:
                answer = "export const add = (a,b) => a+b;\nimport { add, mul } from './s1.js';"
            else:
                answer = "// missing function"
        else:
            answer = system.split()[0]
        self.send_response(200)
        self.end_headers()
        self.wfile.write(json.dumps({"choices": [{"message": {"content": answer}}]}).encode())


def rpc(method, params, notify=False):
    message = dict(jsonrpc="2.0", method=method, params=params)
    if not notify:
        message["id"] = 1
    print(json.dumps(message), file=proc.stdin, flush=True)
    if notify:
        return
    for line in proc.stdout:
        response = json.loads(line)
        if response.get("id") == 1:
            return response["result"]
    raise RuntimeError("MCP закрыл stdout")


def call(name, expect_error=False, **args):
    result = rpc("tools/call", dict(name=name, arguments=args))
    text = result["content"][0]["text"]
    print(name, text[:180], flush=True)
    failed = bool(result.get("isError"))
    if failed and not expect_error and name == "run_check":
        if call("next_step").startswith("Делай: generate_code "):
            print("Повторная генерация с диагностикой Node.js", flush=True)
            return text
    if failed != expect_error:
        raise RuntimeError(f"{name}: {text}")
    return text


with tempfile.TemporaryDirectory() as tmp:
    env = os.environ.copy()
    env["MAS_CHECK_CALCULATOR"] = "1"
    if options.local:
        env["MAS_LOCAL_ONLY"] = "1"
    if offline:
        api = ThreadingHTTPServer(("127.0.0.1", 0), Model)
        threading.Thread(target=api.serve_forever, daemon=True).start()
        url = f"http://127.0.0.1:{api.server_port}/v1"
        env.update(MAS_LOCAL_ONLY="0", LOCAL_LLM_URL=url, FRONTIER_URL=url, LOCAL_LLM_API_KEY="",
                   FRONTIER_MODEL="mock-generator", FRONTIER_API_KEY="offline", MAS_OUT_DIR=tmp)
    with subprocess.Popen(["node", root / "server.js"], cwd=tmp, env=env,
                          stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True) as proc:
        rpc("initialize", dict(protocolVersion="2025-06-18", capabilities={},
                               clientInfo=dict(name="pipe-test", version="1")))
        rpc("notifications/initialized", {}, notify=True)
        assert {t["name"] for t in rpc("tools/list", {})["tools"]} == {
            "plan_app", "next_step", "generate_code", "review_code", "save_code", "run_check"}
        call("generate_code", expect_error=True)
        call("plan_app", request=(
            "s1.js exports named functions add(a,b) and mul(a,b). Both must throw TypeError "
            "if typeof either argument is not 'number'. Otherwise return a+b or a*b. "
            "Start s2.js with import { add, mul } from './s1.js'; and import assert from 'node:assert/strict'; "
            "Test arithmetic with assert.strictEqual and invalid types with assert.throws "
            "like assert.throws(() => add('1', 2), TypeError). Use ES modules only."
        ), steps=2)
        call("run_check", expect_error=True)
        for _ in range(32):
            instruction = call("next_step")
            if "завершён" in instruction:
                break
            name = instruction.split()[1]
            call(name)
        else:
            raise RuntimeError("Превышен лимит шагов теста")
        call("run_check", expect_error=True)
        if offline:
            assert any("Identifier 'add' has already been declared" in p for p in calls)
            assert any("Архитектор:\nПредложи" in p and "Тестировщик:\nНезависимо" in p for p in calls)
            assert any("must reject a string" in p for p in calls)
            api.shutdown()
            api.server_close()
