#!/usr/bin/env python3
# DESCRIPTION
# Stand in for `agy acp` or `vibe-acp` in the agent supervisor tests. A prompt with images is echoed
# with their count and types.
# USAGE
# fake-acp.py [acp]
import base64
import json
import sys
from pathlib import Path

SESSION = "fake-acp-session"
TOOL = {
    "toolCallId": "test-tool",
    "title": "Run tests",
    "kind": "execute",
    "status": "pending",
    "rawInput": {"command": "npm test"},
}
OPTIONS = [
    {"optionId": "allow-this", "name": "Allow once", "kind": "allow_once"},
    {"optionId": "keep-allowing", "name": "Always allow", "kind": "allow_always"},
    {"optionId": "skip-this", "name": "Reject once", "kind": "reject_once"},
]
MODES = {
    "currentModeId": "review",
    "availableModes": [{"id": "review", "name": "Review"}, {"id": "interactive", "name": "Interactive"}],
}
MODELS = {"currentModelId": "test-model", "availableModels": [{"modelId": "test-model", "name": "Test model"}]}


CHOICES = {"model": ["test-model", "next-model"], "thinking": ["low", "high", "max"]}


def config(current: dict[str, str]) -> list[dict[str, object]]:
    return [
        {
            "id": option,
            "category": "thought_level" if option == "thinking" else option,
            "type": "select",
            "currentValue": current[option],
            "options": [{"value": value, "name": value.replace("-", " ").capitalize()} for value in values],
        }
        for option, values in CHOICES.items()
    ]


def send(**fields: object) -> None:
    print(json.dumps({"jsonrpc": "2.0", **fields}), flush=True)


def update(update_type: str, **fields: object) -> None:
    send(method="session/update", params={"sessionId": SESSION, "update": {"sessionUpdate": update_type, **fields}})


def prompt_permission(request_id: int) -> None:
    update("tool_call", **TOOL)
    send(
        method="session/request_permission",
        id=request_id,
        params={"sessionId": SESSION, "toolCall": TOOL, "options": OPTIONS},
    )


def noted(images: list[tuple[str, str]]) -> str:
    """The images as an echo ends with them: `[2 images: image/png, image/gif]`, or nothing."""
    for _, data in images:
        base64.b64decode(data, validate=True)
    kinds = ", ".join(kind for kind, _ in images)
    return f" [{len(images)} image{'s' if len(images) > 1 else ''}: {kinds}]" if images else ""


def main() -> None:
    args = sys.argv[1:]
    if args not in ([], ["acp"]):
        raise ValueError(f"unexpected arguments: {args}")
    load_session = args == ["acp"]
    current = {"model": "test-model", "thinking": "high"}
    prompt_id: int | str | None = None
    cancel_received = False
    permission_cancelled = False
    for line in sys.stdin:
        message = json.loads(line)
        method = message.get("method")
        request_id = message.get("id")
        params = message.get("params", {})
        if message.get("jsonrpc") != "2.0":
            raise ValueError(f"expected JSON-RPC 2.0: {message}")
        if method == "initialize":
            capabilities = params["clientCapabilities"]
            if params["protocolVersion"] != 1 or capabilities != {
                "fs": {"readTextFile": False, "writeTextFile": False}, "terminal": False,
            }:
                raise ValueError(f"unexpected initialize body: {params}")
            send(id=request_id, result={"protocolVersion": 1, "agentCapabilities": {
                "loadSession": load_session, "promptCapabilities": {"image": True},
            }})
        elif method == "session/new":
            if params != {"cwd": str(Path.cwd()), "mcpServers": []}:
                raise ValueError(f"unexpected session/new body: {params}")
            choices = {"modes": MODES, "models": MODELS} if load_session else {"configOptions": config(current)}
            send(id=request_id, result={"sessionId": SESSION, **choices})
        elif method == "session/load" and load_session:
            if params != {"sessionId": SESSION, "cwd": str(Path.cwd()), "mcpServers": []}:
                raise ValueError(f"unexpected session/load body: {params}")
            update("user_message_chunk", content={"type": "text", "text": "run"})
            update("agent_thought_chunk", content={"type": "text", "text": "Tests ran successfully"})
            update("agent_message_chunk", content={"type": "text", "text": "ran tests"})
            image = {"type": "image", "mimeType": "image/png", "data": "iVBORw0KGgo="}
            for message, content in [("u2", {"type": "text", "text": "hold"}), ("u2", image), ("u2", image), ("u3", image)]:
                update("user_message_chunk", content=content, messageId=message)
            send(id=request_id, result={"modes": MODES, "models": MODELS})
        elif method == "session/set_config_option" and not load_session:
            option, value = params.get("configId"), params.get("value")
            if params.get("sessionId") != SESSION or value not in CHOICES.get(option, []):
                raise ValueError(f"unexpected selection: {params}")
            current[option] = value
            send(id=request_id, result={"configOptions": config(current)})
        elif method == "session/set_mode" and load_session:
            if params != {"sessionId": SESSION, "modeId": "interactive"}:
                raise ValueError(f"unexpected mode selection: {params}")
            send(id=request_id, result={})
        elif method == "session/prompt" and params.get("sessionId") == SESSION:
            prompt_id = request_id
            prompt = params["prompt"]
            images = [(part["mimeType"], part["data"]) for part in prompt if part["type"] == "image"]
            if images:
                text = "".join(part["text"] for part in prompt if part["type"] == "text")
                update("agent_message_chunk", content={"type": "text", "text": f"echo: {text}{noted(images)}"})
                send(id=prompt_id, result={"stopReason": "end_turn"})
            elif prompt == [{"type": "text", "text": "run"}]:
                send(
                    method="fs/readTextFile",
                    id="read",
                    params={"sessionId": SESSION, "path": str(Path.cwd() / "fake.txt")},
                )
            elif prompt == [{"type": "text", "text": "hold"}]:
                prompt_permission(32)
            elif len(prompt) == 1 and prompt[0].get("type") == "text" and prompt[0].get("text", "").startswith(("Message from ", "You are agent ", "plain")):
                update("agent_message_chunk", content={"type": "text", "text": f"echo: {prompt[0]['text']}"})
                send(id=prompt_id, result={"stopReason": "end_turn"})
            else:
                raise ValueError(f"unexpected prompt: {prompt}")
        elif method is None and request_id == "read" and message.get("error", {}).get("code") == -32601:
            prompt_permission(31)
        elif method is None and request_id == 31:
            if message.get("result") != {"outcome": {"outcome": "selected", "optionId": "keep-allowing"}}:
                raise ValueError(f"unexpected permission response: {message}")
            update("tool_call_update", toolCallId=TOOL["toolCallId"], status="completed", content=[
                {"type": "content", "content": {"type": "text", "text": "PASS 14 tests"}},
            ])
            update("agent_message_chunk", content={"type": "text", "text": "ran "})
            update("agent_message_chunk", content={"type": "text", "text": "tests"})
            send(id=prompt_id, result={"stopReason": "end_turn"})
        elif method == "session/cancel" and params == {"sessionId": SESSION} and "id" not in message:
            cancel_received = True
        elif method is None and request_id == 32 and message.get("result") == {"outcome": {"outcome": "cancelled"}}:
            permission_cancelled = True
        else:
            raise ValueError(f"unexpected message: {message}")
        if cancel_received and permission_cancelled:
            send(id=prompt_id, result={"stopReason": "cancelled"})
            cancel_received = permission_cancelled = False


if __name__ == "__main__":
    main()
