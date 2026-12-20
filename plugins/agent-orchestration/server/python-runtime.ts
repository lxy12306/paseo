// Bundled with the server entry so a directory or managed plugin runs the same bridge.
export const pythonRuntime = String.raw`
import ast
import asyncio
import contextvars
import inspect
import itertools
import json
import os
import sys
import threading
import traceback

wire = sys.stdout
initial = json.loads(sys.stdin.readline())
pending = {}
turn_ids = itertools.count(1)
agent_ids = itertools.count(1)
stage_ids = itertools.count()
stage = contextvars.ContextVar("phase", default=-1)


def send(event):
    wire.write(json.dumps(event, ensure_ascii=True, allow_nan=False) + "\n")
    wire.flush()


def phase(name):
    index = next(stage_ids)
    stage.set(index)
    send({"op": "phase", "index": index, "name": str(name)})


def log(*values):
    send({"op": "log", "phase": stage.get(), "text": " ".join(map(str, values))})


class Output:
    encoding = "utf-8"

    def __init__(self):
        self.buffered = ""

    def write(self, value):
        lines = (self.buffered + value).split("\n")
        self.buffered = lines.pop()
        for line in lines:
            log(line)
        return len(value)

    def flush(self):
        if self.buffered:
            log(self.buffered)
            self.buffered = ""

    def isatty(self):
        return False


def receive(loop):
    def deliver(response):
        future = pending.get(response["id"])
        if future is None or future.done():
            return
        if "error" in response:
            future.set_exception(RuntimeError(response["error"]))
        else:
            future.set_result(response.get("value"))

    with os.fdopen(os.dup(0), "rb", buffering=0) as stream:
        for line in stream:
            response = json.loads(line)
            try:
                loop.call_soon_threadsafe(deliver, response)
            except RuntimeError:
                # A canceled sibling can reply after asyncio.run has closed the loop.
                if loop.is_closed():
                    return
                raise


async def request(op, **data):
    key = next(turn_ids)
    future = asyncio.get_running_loop().create_future()
    pending[key] = future
    try:
        send(dict(data, op=op, id=key, phase=stage.get()))
        return await future
    except asyncio.CancelledError:
        send({"op": "cancel", "id": key})
        raise
    finally:
        pending.pop(key, None)


class agent:
    def __init__(self, prompt=None, schema=None, role=None, type_name="self",
                 workspace="inherit", model="inherit"):
        self.key = next(agent_ids)
        self.prompt = prompt
        self.schema = schema
        self.role = role or "Agent " + str(self.key)
        self.model = model
        self.workspace = workspace
        self.type_name = type_name
        self.lock = asyncio.Lock()

    async def __call__(self, prompt, schema=None):
        async with self.lock:
            return await request("turn", key=self.key, prompt=prompt,
                                 schema=schema if schema is not None else self.schema,
                                 role=self.role, model=self.model, workspace=self.workspace,
                                 type_name=self.type_name)

    def __await__(self):
        return self(self.prompt, self.schema).__await__()


async def call(fn, item):
    result = fn(item)
    return await result if inspect.isawaitable(result) else result


async def parallel(items, fn):
    tasks = [asyncio.create_task(call(fn, item)) for item in items]
    try:
        return await asyncio.gather(*tasks)
    except BaseException:
        for task in tasks:
            task.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)
        raise


async def pipeline(items, fn):
    return [await call(fn, item) for item in items]


async def trajectory(step_type=None, tool_name=None, start=None, end=None, last_n=None):
    entries = initial["history"]
    if step_type is not None:
        entries = [e for e in entries if e.get("item", {}).get("type") == step_type]
    if tool_name is not None:
        entries = [e for e in entries if e.get("item", {}).get("name") == tool_name]
    entries = entries[start:end]
    return entries if last_n is None else entries[-last_n:] if last_n else []


async def execute():
    threading.Thread(target=receive, args=(asyncio.get_running_loop(),), daemon=True).start()
    namespace = dict(phase=phase, log=log, agent=agent, parallel=parallel, pipeline=pipeline,
                     trajectory=trajectory, args=initial["args"], WORKSPACES=initial["workspaces"],
                     CONVERSATION_ID=initial["conversation"], STEP_INDEX=initial["step"],
                     WORKFLOW_SHARED_DIR=initial.get("shared_directory"),
                     WORKFLOW_OPTIMIZATION_DIR=initial.get("optimization_directory"),
                     __name__="__main__", __file__=initial["filename"])
    program = compile(initial["source"], initial["filename"], "exec",
                      flags=ast.PyCF_ALLOW_TOP_LEVEL_AWAIT, dont_inherit=True)
    result = eval(program, namespace)
    if inspect.isawaitable(result):
        await result


sys.stdout = Output()
try:
    asyncio.run(execute())
    sys.stdout.flush()
    send({"op": "done"})
except BaseException as error:
    sys.stdout.flush()
    summary = "".join(traceback.format_exception_only(type(error), error)).strip()
    send({"op": "failed", "error": summary})
    traceback.print_exc()
    sys.exit(1)
`;
