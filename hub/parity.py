# DESCRIPTION: Compare the Bun and Rust hub APIs and their PostgreSQL effects.
# USAGE: TRAME_PG_BIN=/path/to/pg/bin python3 hub/parity.py [--candidate ./target/debug/trame-hub]
import argparse
import base64
from collections.abc import Callable, Sequence
from contextlib import ExitStack
from dataclasses import dataclass
from datetime import datetime, timezone
from difflib import unified_diff
from hashlib import sha256
from http.client import HTTPConnection, HTTPSConnection
import json
import os
from pathlib import Path
import re
import secrets
import shlex
import socket
import ssl
import subprocess
import sys
import tempfile
import time
from typing import TypedDict, cast
from uuid import UUID


ROOT = Path(__file__).resolve().parents[1]
HOST = "127.0.0.1"
MEMBER = "00000000-0000-4000-8000-000000000101"
GUEST = "00000000-0000-4000-8000-000000000102"
DELETED_GUEST = "00000000-0000-4000-8000-000000000103"
MISSING = "00000000-0000-4000-8000-000000000000"
SEED_TIME = "2000-01-01T00:00:00Z"
TABLES = (
    "users", "devices", "statuses", "pages", "sessions", "session_events", "page_comments", "session_links",
    "udb_databases", "udb_properties",
)
CLOCK_FIELDS = {"at", "created_at", "updated_at", "last_touched", "done_at"}
# per-run secrets and ids no change_log row ties together
MASKED_FIELDS = {"token", "expires_at"}
VISITOR_TAG = re.compile(r'"visitor_tag":"[0-9a-f]{8}"')
LINK_TOKEN = "parity-page-link-token"
SITE = "https://parity.sites.example"
VISITOR = "visitor-parity-aaaaaaaa"
UUID_TEXT = re.compile(r"\b[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\b", re.IGNORECASE)

type Json = dict[str, Json] | list[Json] | str | int | float | bool | None


class Change(TypedDict):
    rev: int
    entity: str
    row_id: str
    op: str
    at: str
    actor: str | None
    source: str | None


class Snapshot(TypedDict):
    rows: dict[str, list[Json]]
    changes: list[Change]
    revision: int


@dataclass(frozen=True)
class Observation:
    name: str
    expected_status: int
    status: int
    body: Json
    state: Snapshot
    errors: list[str]
    known: str | None = None


def get_protocol() -> str:
    source = (ROOT / "protocol/entities.ts").read_text()
    match = re.search(r"^export const PROTOCOL_VERSION = (\d+);$", source, re.MULTILINE)
    if match is None:
        raise RuntimeError("protocol version is missing from protocol/entities.ts")
    return match[1]


def available_port() -> int:
    with socket.socket() as sock:
        sock.bind((HOST, 0))
        return sock.getsockname()[1]


def run(command: Sequence[str | Path], sql: str | None = None, *, env: dict[str, str] | None = None) -> str:
    result = subprocess.run(command, cwd=ROOT, input=sql, env=env, capture_output=True, text=True, timeout=30)
    if result.returncode:
        raise RuntimeError(f"{Path(command[0]).name} failed: {result.stderr.strip()}")
    return result.stdout.strip()


def start(stack: ExitStack, log: Path, command: Sequence[str | Path], env: dict[str, str]) -> subprocess.Popen[bytes]:
    with log.open("wb") as output:
        process = subprocess.Popen(command, cwd=ROOT, env=env, stdout=output, stderr=output)

    def stop() -> None:
        if process.poll() is None:
            process.terminate()
            try:
                process.wait(timeout=5)
            except subprocess.TimeoutExpired:
                process.kill()
                process.wait()

    stack.callback(stop)
    return process


def wait_ready(process: subprocess.Popen[bytes], log: Path, probe: Callable[[], bool]) -> None:
    deadline = time.monotonic() + 15
    while process.poll() is None and time.monotonic() < deadline:
        try:
            if probe():
                return
        except ConnectionRefusedError:
            pass
        time.sleep(0.05)
    raise RuntimeError(f"{log.stem} did not start:\n{log.read_text()}")


def postgres(stack: ExitStack, work: Path, pg_bin: Path) -> str:
    port = available_port()
    database = work / "postgres"
    password = secrets.token_hex(32)
    pg_password = work / "pg-password"
    pg_password.write_text(password + "\n")
    run([
        pg_bin / "initdb", "-D", database, "-U", "parity", "-A", "scram-sha-256",
        "--pwfile", pg_password, "--no-locale", "--encoding=UTF8",
    ])
    pg_password.unlink()

    log = work / "postgres.log"
    command = [pg_bin / "postgres", "-D", database, "-h", HOST, "-p", str(port), "-k", ""]
    process = start(stack, log, command, dict(os.environ))

    def listening() -> bool:
        with socket.create_connection((HOST, port), timeout=1):
            return True

    wait_ready(process, log, listening)
    return f"postgres://parity:{password}@{HOST}:{port}"


@dataclass(frozen=True)
class CertificatePaths:
    ca: Path
    cert: Path
    key: Path


def certificate(work: Path) -> CertificatePaths:
    paths = CertificatePaths(work / "ca.crt", work / "server.crt", work / "server.key")
    ca_key, csr, extensions = work / "ca.key", work / "server.csr", work / "server.ext"
    run([
        "openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1",
        "-subj", "/CN=trame-hub-parity-ca", "-addext", "basicConstraints=critical,CA:TRUE",
        "-addext", "keyUsage=critical,keyCertSign,cRLSign", "-out", paths.ca, "-keyout", ca_key,
    ])
    run([
        "openssl", "req", "-new", "-newkey", "rsa:2048", "-nodes",
        "-subj", "/CN=trame-hub-parity", "-out", csr, "-keyout", paths.key,
    ])
    extensions.write_text(f"subjectAltName=IP:{HOST}\nextendedKeyUsage=serverAuth\n")
    run([
        "openssl", "x509", "-req", "-days", "1", "-in", csr, "-CA", paths.ca, "-CAkey", ca_key,
        "-CAcreateserial", "-extfile", extensions, "-out", paths.cert,
    ])
    return paths


@dataclass(frozen=True)
class Hub:
    port: int
    public_port: int
    psql: Path
    url: str
    tls: ssl.SSLContext
    protocol: str
    tokens: dict[str, str]
    started_at: datetime

    def query(self, sql: str) -> str:
        return run([self.psql, "-XqAt", "-v", "ON_ERROR_STOP=1", "-d", self.url, "-f", "-"], sql)

    def request(
        self, path: str, method: str = "GET", body: Json | bytes = None, token: str | None = "member",
        protocol: str | None = "current", *, public: bool = False, headers: dict[str, str] | None = None,
    ) -> tuple[int, Json]:
        headers = {"content-type": "application/json", **(headers or {})}
        if token is not None:
            headers["authorization"] = f"Bearer {self.tokens.get(token, token)}"
        if protocol is not None:
            headers["x-trame-protocol"] = self.protocol if protocol == "current" else protocol
        # the public link listener is plain HTTP behind the front proxy
        connection = (
            HTTPConnection(HOST, self.public_port, timeout=5) if public
            else HTTPSConnection(HOST, self.port, timeout=5, context=self.tls)
        )
        try:
            payload = body if isinstance(body, bytes) or body is None else json.dumps(body)
            connection.request(method, path, payload, headers)
            response = connection.getresponse()
            data = response.read()
            try:
                return response.status, cast(Json, json.loads(data))
            except json.JSONDecodeError:
                return response.status, {"non-json response": data.decode(errors="replace")}
        finally:
            connection.close()

    def websocket(self, query: str, sends: Sequence[Json], replies: int, during: str | None = None) -> tuple[int, Json]:
        """Opens /ws, sends `sends`, runs `during` SQL, then reads `replies` text messages (or the refused handshake)."""
        raw = socket.create_connection((HOST, self.port), timeout=5)
        with self.tls.wrap_socket(raw, server_hostname=HOST) as sock:
            key = base64.b64encode(secrets.token_bytes(16)).decode()
            sock.sendall((
                f"GET /ws{query} HTTP/1.1\r\nHost: {HOST}:{self.port}\r\nUpgrade: websocket\r\n"
                f"Connection: Upgrade\r\nSec-WebSocket-Key: {key}\r\nSec-WebSocket-Version: 13\r\n\r\n"
            ).encode())
            data = b""
            while b"\r\n\r\n" not in data:
                chunk = sock.recv(4096)
                if not chunk:
                    break
                data += chunk
            head, _, rest = data.partition(b"\r\n\r\n")
            status = int(head.split(b" ", 2)[1])
            if status != 101:
                length = re.search(rb"(?i)content-length: *(\d+)", head)
                while length and len(rest) < int(length[1]):
                    rest += sock.recv(4096)
                return status, cast(Json, json.loads(rest)) if rest else None
            for message in sends:
                payload = json.dumps(message).encode()
                mask = secrets.token_bytes(4)
                sock.sendall(bytes([0x81, 0x80 | len(payload)]) + mask + bytes(b ^ mask[i % 4] for i, b in enumerate(payload)))
            if during is not None:
                self.query(during)
            buffer = rest
            received: list[Json] = []

            def take(n: int) -> bytes:
                nonlocal buffer
                while len(buffer) < n:
                    chunk = sock.recv(4096)
                    if not chunk:
                        raise ConnectionError("websocket closed")
                    buffer += chunk
                out, buffer = buffer[:n], buffer[n:]
                return out

            while len(received) < replies:
                first, second = take(2)
                length = second & 0x7F
                if length == 126:
                    length = int.from_bytes(take(2))
                elif length == 127:
                    length = int.from_bytes(take(8))
                payload = take(length)
                if first & 0x0F == 0x1:
                    received.append(cast(Json, json.loads(payload)))
                elif first & 0x0F == 0x8:
                    break
            return 101, received

    def snapshot(self, after_rev: int) -> Snapshot:
        tables = ",".join(
            f"'{table}', (select coalesce(jsonb_agg(t order by id), '[]') from {table} t)" for table in TABLES
        )
        return cast(Snapshot, json.loads(self.query(f"""
            set time zone 'UTC';
            select jsonb_build_object(
              'rows', jsonb_build_object({tables}),
              'revision', (select last_value from change_log_rev_seq),
              'changes', (select coalesce(jsonb_agg(c order by rev), '[]') from change_log c where rev > {after_rev})
            );
        """)))


def boot_hub(
    stack: ExitStack, work: Path, base_url: str, psql: Path, label: str, command: list[str],
    mint_command: list[str], invite_command: list[str], paths: CertificatePaths, protocol: str,
) -> tuple[Hub, int]:
    run([
        psql, "-XqAt", "-v", "ON_ERROR_STOP=1", "-d", f"{base_url}/postgres",
        "-c", f"create database {label} template template0",
    ])
    tokens: dict[str, str] = {}
    port = available_port()
    public_port = available_port()
    while public_port == port:
        public_port = available_port()
    hub = Hub(
        port, public_port, psql, f"{base_url}/{label}", ssl.create_default_context(cafile=str(paths.ca)),
        protocol, tokens, datetime.now(timezone.utc),
    )
    run([psql, "-XqAt", "-v", "ON_ERROR_STOP=1", "-d", hub.url, "-f", ROOT / "db/schema.sql"])
    hub.query(f"""
        update users set updated_at = '{SEED_TIME}';
        update statuses set updated_at = '{SEED_TIME}';
        insert into users (id, name, role, origin, updated_at, deleted) values
          ('{GUEST}', 'Guest', 'guest', 'parity', '{SEED_TIME}', false),
          ('{DELETED_GUEST}', 'Gone', 'guest', 'parity', '{SEED_TIME}', true);
        insert into devices (id, node_id, user_id, origin, updated_at) values
          ('00000000-0000-4000-8000-000000000201', 'member', '{MEMBER}', 'parity', '{SEED_TIME}'),
          ('00000000-0000-4000-8000-000000000202', 'guest', '{GUEST}', 'parity', '{SEED_TIME}'),
          ('00000000-0000-4000-8000-000000000203', 'deleted-guest', '{DELETED_GUEST}', 'parity', '{SEED_TIME}');
    """)
    after_rev = int(hub.query("select last_value from change_log_rev_seq;"))

    log = work / f"{label}.log"
    env = {
        **os.environ,
        "DATABASE_URL": hub.url,
        "PORT": str(hub.port),
        "TRACKER_API_HOST": HOST,
        "TRACKER_API_PUBLIC_PORT": str(public_port),
        "TRACKER_LINK_PORT": str(public_port),
        "TRACKER_LINK_TLS": "0",
        "TRACKER_LINK_WEB_DIR": str(ROOT / "app/web/dist-link"),
        "TRACKER_API_CERT": str(paths.cert),
        "TRACKER_API_KEY": str(paths.key),
        "TRACKER_FORMULA_PASSWORD": "",
        "TZ": "UTC",
    }
    for node, expected_user, explicit_user in (
        ("member", MEMBER, None),
        ("guest", GUEST, None),
        ("deleted-guest", DELETED_GUEST, None),
        ("mint-member", MEMBER, None),
        ("mint-guest", GUEST, GUEST),
    ):
        mint = [*mint_command, node]
        if explicit_user is not None:
            mint.append(explicit_user)
        token = run(mint, env=env)
        if not re.fullmatch(r"[A-Za-z0-9_-]{43}", token):
            raise RuntimeError(f"{label} token mint did not print an opaque token")
        token_hash = sha256(token.encode()).hexdigest()
        if hub.query(f"select node_id from api_tokens where token_hash='{token_hash}' and not revoked") != node:
            raise RuntimeError(f"{label} token mint did not store the token hash for {node}")
        if hub.query(f"select user_id from devices where node_id='{node}' and not deleted;") != expected_user:
            raise RuntimeError(f"{label} token mint did not bind {node} to the expected user")
        tokens[node] = token
    tokens["invited"] = run([*invite_command, "Invited", "invited"], env=env)
    if hub.query("select u.role from devices d join users u on u.id = d.user_id where d.node_id = 'invited'") != "guest":
        raise RuntimeError(f"{label} invite did not bind a new guest to its device")
    for index, (token_name, node) in enumerate((("unbound", "unbound"), ("revoked", "member"))):
        token = secrets.token_urlsafe(32)
        tokens[token_name] = token
        token_hash = sha256(token.encode()).hexdigest()
        revoked = "true" if token_name == "revoked" else "false"
        hub.query(f"""
            insert into api_tokens (id, token_hash, node_id, created_at, revoked)
            values ('00000000-0000-4000-8000-00000000030{index}', '{token_hash}', '{node}', '{SEED_TIME}', {revoked});
        """)
    process = start(stack, log, command, env)
    wait_ready(process, log, lambda: hub.request("/health", token=None, protocol=None)[0] == 200)
    return hub, after_rev


def response_id(body: Json) -> str:
    value = body.get("id") if isinstance(body, dict) else None
    if isinstance(value, str):
        try:
            return str(UUID(value))
        except ValueError:
            pass
    return MISSING


def exercise(hub: Hub, after_rev: int) -> tuple[list[Observation], datetime, datetime]:
    previous = hub.snapshot(after_rev)
    observations: list[Observation] = []

    def case(
        name: str, path: str, expected: int, method: str = "GET", body: Json | bytes = None,
        token: str | None = "member", protocol: str | None = "current", *, entity: str | None = None,
        rollback: bool = False, expected_error: str | None = None, writes: tuple[str | None, str | None] | None = None,
        public: bool = False, headers: dict[str, str] | None = None, mask: Sequence[str] = (),
        known: str | None = None, send: Callable[[], tuple[int, Json]] | None = None,
    ) -> Json:
        """One request; `writes` (actor, source) allows a write without a response id, `known` names a justified difference."""
        nonlocal previous
        if send is None:
            status, payload = hub.request(path, method, body, token, protocol, public=public, headers=headers)
        else:
            status, payload = send()
        state = hub.snapshot(after_rev)
        errors = []
        if expected_error is not None and payload != {"error": expected_error}:
            errors.append(f"expected error {expected_error!r}, received {payload!r}")
        changes = state["changes"][len(previous["changes"]):]
        if entity is not None:
            if not changes or any(change["actor"] != MEMBER or change["source"] != "api" for change in changes):
                errors.append("successful write must log the authenticated actor and api source")
            if not any(change["entity"] == entity and change["row_id"] == response_id(payload) for change in changes):
                errors.append(f"successful write must return the {entity} UUID recorded in change_log")
        elif writes is not None:
            if not changes or any((change["actor"], change["source"]) != writes for change in changes):
                errors.append(f"write must log actor and source {writes}")
        else:
            if state["rows"] != previous["rows"] or state["changes"] != previous["changes"]:
                errors.append("request changed persisted rows or change_log")
            expected_revision = previous["revision"] + int(rollback)
            if state["revision"] != expected_revision:
                errors.append(f"change_log identity sequence is {state['revision']}, expected {expected_revision}")
        shown = {k: "<masked>" if k in mask else v for k, v in payload.items()} if isinstance(payload, dict) else payload
        observations.append(Observation(name, expected, status, shown, state, errors, known))
        previous = state
        return payload

    def setup(sql: str) -> None:
        nonlocal previous
        hub.query(sql)
        previous = hub.snapshot(after_rev)

    case("open health", "/health", 200, token=None, protocol=None)
    case("missing token", "/api/board", 401, token=None)
    case("unknown token", "/api/board", 401, token="invalid")
    case("revoked token", "/api/board", 401, token="revoked")
    case("missing protocol", "/api/board", 400, protocol=None)
    case("old protocol", "/api/board", 400, protocol=str(int(hub.protocol) - 1))
    case("guest", "/api/board", 403, token="guest")
    case("deleted guest", "/api/board", 403, token="deleted-guest")
    case("unbound token", "/api/board", 403, token="unbound")
    case("guest write", "/api/sessions", 403, "POST", {"title": "denied"}, token="guest")
    case("laptop-only route", "/api/status", 404)
    case("unknown API route", "/api/parity-unknown", 404)
    case("member board", "/api/board", 200)
    case("POST to a read-only board", "/api/board", 200, "POST", {})
    case("minted device with implicit member binding", "/api/board", 200, token="mint-member")
    case("minted device with explicit guest binding", "/api/board", 403, token="mint-guest")
    case(
        "malformed page JSON", "/api/pages", 400, "POST", b'{"title":',
        known="the parse error text: Bun's JSON parser, Rust's V8-style wording",
    )

    # Resolving the missing home project allocates a change_log revision before content validation fails.
    case("write followed by 400", "/api/pages", 400, "POST", {
        "title": "bad", "repo_path": "/parity/rollback/repo", "content": {},
    }, rollback=True)

    case("track with project, story and log", "/api/sessions", 200, "POST", {
        "title": "Headless track", "repo_path": "/parity/work/repo", "branch": "feat/x", "story": "Hub story",
        "client": "Hub project", "summary": "First log",
    }, entity="sessions")
    case("board after track", "/api/board", 200)
    created = case("create page", "/api/pages", 200, "POST", {
        "title": "Hub page", "repo_path": "/parity/work/repo",
        "content": [{"id": "b1", "type": "text", "text": "first block"}],
    }, entity="pages")
    page_id = response_id(created)
    case("create anchored comment", "/api/comments", 200, "POST", {
        "page_id": page_id, "block_id": "b1", "body": "from the hub",
    }, entity="page_comments")
    for method in ("PATCH", "PUT", "DELETE"):
        case(f"unsupported {method} on a page", f"/api/pages/{page_id}", 405, method, {"status": "archived"})
    case("page contents and comment", f"/api/pages/{page_id}", 200)

    database = case("create user database", "/api/udb", 200, "POST", {"name": "Scores"}, entity="udb_databases")
    properties_path = f"/api/udb/{response_id(database)}/props"
    case("create numeric property", properties_path, 200, "POST", {
        "name": "n", "type": "number", "config": {},
    }, entity="udb_properties")
    case("formula disabled by default", properties_path, 400, "POST", {
        "name": "triple", "type": "formula", "config": {"expr": "n * 3"},
    }, expected_error="invalid formula: formulas are not evaluated on this hub")
    sync_cases(case, hub, after_rev)
    usage_cases(case)
    comment_link_cases(case, page_id)
    page_link_cases(case, setup, page_id)
    websocket_cases(case, hub)
    return observations, hub.started_at, datetime.now(timezone.utc)


type Case = Callable[..., Json]
SYNC_PAGE = "00000000-0000-4000-8000-000000000401"


def sync_page(title: str, updated_at: str, owner: str = MEMBER, page: str = SYNC_PAGE) -> Json:
    return {
        "mutationId": f"parity:pages:{title}", "entity": "pages", "id": page, "op": "upsert", "value": {
            "id": page, "parent_id": None, "kind": "page", "title": title, "icon": None, "brief": "", "tags": [],
            "client_id": None, "status": "open", "content": [], "color": None, "sort_key": "a0", "owner_id": owner,
            "origin": "parity", "updated_at": updated_at, "deleted": False,
        },
    }


def sync_cases(case: Case, hub: Hub, after_rev: int) -> None:
    empty = {"cursor": None, "mutations": []}
    case("sync without token", "/sync", 401, "POST", empty, token=None)
    case("sync at an old protocol", "/sync", 400, "POST", empty, protocol=str(int(hub.protocol) - 1))
    case("sync malformed body", "/sync", 400, "POST", b'{"cursor":')
    case("sync without cursor", "/sync", 400, "POST", {"mutations": []})
    case("sync without LWW envelope", "/sync", 400, "POST", {"cursor": 0, "mutations": [{
        "mutationId": "m", "entity": "pages", "id": SYNC_PAGE, "op": "upsert", "value": {"id": SYNC_PAGE},
    }]})
    case("sync over the page limit", "/sync", 400, "POST", {"cursor": 0, "mutations": [], "limit": 5000})
    case("sync member snapshot", "/sync", 200, "POST", empty)
    bad = {
        "mutationId": "parity:bad", "entity": "session_events", "id": "00000000-0000-4000-8000-000000000402",
        "op": "upsert", "value": {
            "id": "00000000-0000-4000-8000-000000000402", "session_id": "00000000-0000-4000-8000-0000000004ff",
            "at": SEED_TIME, "summary": "x", "kind": "log", "origin": "parity", "updated_at": SEED_TIME, "deleted": False,
        },
    }
    case(
        "sync push of a bad mutation", "/sync", 200, "POST", {"cursor": None, "mutations": [bad]},
        known="Bun answers 500: its raw savepoints don't survive a failed query under postgres.js;"
        " Rust rejects the mutation alone and acks the rest, as the protocol says",
    )
    case("sync push, then a page of the log", "/sync", 200, "POST", {"cursor": after_rev, "mutations": [
        sync_page("synced", "2026-07-16T10:00:00.000Z"),
    ], "limit": 3}, writes=(MEMBER, "api"))
    case("sync stale push still acks", "/sync", 200, "POST", {"cursor": None, "mutations": [
        sync_page("stale", "2026-07-16T09:00:00.000Z"),
    ]})
    case("sync soft delete", "/sync", 200, "POST", {"cursor": after_rev, "mutations": [{
        "mutationId": "parity:delete", "entity": "pages", "id": SYNC_PAGE, "op": "delete",
        "value": {"updated_at": "2026-07-16T11:00:00.000Z"},
    }], "limit": 2000}, writes=(MEMBER, "api"))
    case("sync guest snapshot", "/sync", 200, "POST", empty, token="guest")
    case("sync unbound snapshot", "/sync", 200, "POST", empty, token="unbound")
    case("sync guest write refused", "/sync", 200, "POST", {"cursor": None, "mutations": [
        sync_page("guest", "2026-07-16T12:00:00.000Z", MEMBER, "00000000-0000-4000-8000-000000000403"),
    ]}, token="guest")
    case(
        "sync deleted guest snapshot", "/sync", 200, "POST", empty, token="deleted-guest",
        known="Bun treats a deleted user as a member here; Rust gives it a guest's empty grants",
    )


def usage_cases(case: Case) -> None:
    rows = [
        {"d": "2026-10-01", "p": None, "r": "acme", "a": "claude", "m": None, "prompts": 5, "tokens": 0},
        {"d": "2026-10-02", "p": None, "r": "acme", "a": "claude", "m": "gpt", "prompts": 2, "tokens": 900},
        {"d": "2026-10-02", "p": None, "r": "acme", "a": "claude", "m": "gpt", "prompts": 3, "tokens": 100},
    ]
    case("usage without token", "/usage?since=2026-01-01", 401, token=None, protocol=None)
    case("usage for a guest", "/usage?since=2026-01-01", 403, token="guest", protocol=None)
    case("usage with a bad day", "/usage?since=2026-1-01", 400, protocol=None)
    case("usage with a negative count", "/usage", 400, "PUT", {"from": "2026-10-01", "rows": [rows[0] | {"prompts": -1}]},
         protocol=None)
    case("usage store", "/usage", 200, "PUT", {"from": "2026-10-01", "rows": rows}, token="mint-member", protocol=None)
    case("usage from the user's other devices", "/usage?since=2026-09-01", 200, protocol=None)


def comment_link_cases(case: Case, page_id: str) -> None:
    mint = {"page_id": page_id, "origins": [SITE]}
    link = case("comment link mint", "/api/comment-links", 200, "POST", mint, protocol=None, mask=("id",))
    case("comment link mint by a guest", "/api/comment-links", 403, "POST", mint, token="guest", protocol=None)
    case("comment link with a path origin", "/api/comment-links", 400, "POST", mint | {"origins": [f"{SITE}/x"]},
         protocol=None)
    case("comment link with a zero ttl", "/api/comment-links", 400, "POST", mint | {"ttl_days": 0}, protocol=None)
    token = cast(dict[str, str], link)["token"]

    def public(name: str, path: str, expected: int, method: str = "GET", body: Json = None, **headers: str) -> Json:
        return case(name, path, expected, method, body, None, None, public=True, headers={
            "origin": SITE, "x-hc-link": token, "x-hc-visitor": VISITOR, **headers,
        }, writes=(None, "link") if expected == 200 and method == "POST" else None)

    public("comment link preflight", "/l/c/threads", 204, "OPTIONS")
    public("comment link preflight from a foreign origin", "/l/c/threads", 403, "OPTIONS", origin="https://evil.example")
    public("comment link unknown token", "/l/c/threads", 401, **{"x-hc-link": "nope"})
    public("comment link foreign origin", "/l/c/threads", 403, origin="https://evil.example")
    comment = {
        "block_id": "html:abc123def456", "anchor": "§ Model", "body": "from a visitor", "name": "Carlo",
        "meta": {"html": {"quote": "price_lines", "heading": "Model"}},
    }
    public("comment link without visitor", "/l/c/comments", 400, "POST", comment, **{"x-hc-visitor": "short"})
    public("comment link post", "/l/c/comments", 200, "POST", comment)
    public("comment link threads", "/l/c/threads", 200)
    public("comment link resolve", "/l/c/threads/resolve", 200, "POST", {"block_id": "html:abc123def456", "resolved": True})
    case("comment link revoke", f"/api/comment-links/{cast(dict[str, str], link)['id']}", 200, "DELETE",
         protocol=None, mask=("revoked",))
    public("comment link after revoke", "/l/c/threads", 401)


def page_link_cases(case: Case, setup: Callable[[str], None], page_id: str) -> None:
    token_hash = sha256(LINK_TOKEN.encode()).hexdigest()
    setup(f"insert into page_links (page_id, token_hash, origin) values ('{page_id}', '{token_hash}', 'parity')")
    entry = re.search(r'src="/l/assets/([^"]+\.js)"', (ROOT / "app/web/dist-link/link.html").read_text())
    if entry is None:
        raise RuntimeError("app/web/dist-link/link.html names no entry script: run just link-build")
    case("page link", f"/l/{LINK_TOKEN}", 200, token=None, protocol=None, public=True)
    case("page link outside its subtree", f"/l/{LINK_TOKEN}/p/{MISSING}", 404, token=None, protocol=None, public=True)
    case("page link unknown token", "/l/parity-unknown", 404, token=None, protocol=None, public=True)
    case("page link viewer entry", f"/l/assets/{entry[1]}", 200, token=None, protocol=None, public=True)
    case("page link missing asset", "/l/assets/nope.js", 404, token=None, protocol=None, public=True)


def websocket_cases(case: Case, hub: Hub) -> None:
    def ws(query: str, sends: Sequence[Json], replies: int, during: str | None = None) -> Callable[[], tuple[int, Json]]:
        return lambda: hub.websocket(query, sends, replies, during)

    head = int(hub.query("select coalesce(max(rev), 0) from change_log"))
    member = f"?token={hub.tokens['member']}"
    case("websocket without upgrade", "/ws", 426, token=None, protocol=None)
    case("websocket with a bad token", "/ws", 401, send=ws("?token=nope", [], 0))
    case("websocket stale hello", "/ws", 101, send=ws(member, [{"type": "hello", "cursor": 0}], 1))
    case("websocket current hello, then ping", "/ws", 101,
         send=ws(member, [{"type": "hello", "cursor": head}, {"type": "ping"}], 1))
    case("websocket nudge after a write", "/ws", 101, writes=(None, None), send=ws(
        f"?token={hub.tokens['guest']}", [{"type": "ping"}], 2,
        "insert into pages (id, title, origin) values ('00000000-0000-4000-8000-000000000404', 'ws', 'parity')",
    ))


def normalize(value: Json, aliases: dict[str, str], start_time: datetime, end_time: datetime, key: str = "") -> Json:
    if isinstance(value, dict):
        return {
            aliases.get(k, k): "<masked>" if k == "visitor_tag" else normalize(v, aliases, start_time, end_time, k)
            for k, v in value.items()
        }
    if isinstance(value, list):
        return [normalize(item, aliases, start_time, end_time, key) for item in value]
    if isinstance(value, str):
        if key in MASKED_FIELDS:
            return "<masked>"
        value = VISITOR_TAG.sub('"visitor_tag":"<masked>"', value)
        if key in CLOCK_FIELDS:
            try:
                stamp = datetime.fromisoformat(value.replace("Z", "+00:00"))
                if stamp.tzinfo and start_time <= stamp <= end_time:
                    return "<runtime timestamp>"
            except ValueError:
                pass
        return UUID_TEXT.sub(lambda match: aliases.get(match[0], match[0]), value)
    return value


def canonical(
    observation: Observation, start_time: datetime, end_time: datetime,
) -> dict[str, Json]:
    aliases = {}
    # First write ties generated UUIDs to the same row across response, storage and change_log.
    for change in observation.state["changes"]:
        aliases.setdefault(change["row_id"], f"<{change['entity']}@{change['rev']}>")
    # The Bun driver serializes timestamps at millisecond precision.
    start_time = start_time.replace(microsecond=(start_time.microsecond // 1000) * 1000)
    rows: dict[str, Json] = {
        table: sorted((normalize(row, aliases, start_time, end_time) for row in entries), key=dump)
        for table, entries in observation.state["rows"].items()
    }
    return {
        "status": observation.status,
        "body": normalize(observation.body, aliases, start_time, end_time),
        "rows": rows,
        "change_log": normalize(cast(Json, observation.state["changes"]), aliases, start_time, end_time),
        "change_log_sequence": observation.state["revision"],
    }


def dump(value: Json) -> str:
    return json.dumps(value, indent=2, sort_keys=True, ensure_ascii=False)


type Trace = tuple[list[Observation], datetime, datetime]


def compare(bun: Trace, candidate: Trace) -> bool:
    bun_cases, bun_start, bun_end = bun
    candidate_cases, candidate_start, candidate_end = candidate
    failed = known = 0
    for reference, actual in zip(bun_cases, candidate_cases, strict=True):
        expected_json = dump(canonical(reference, bun_start, bun_end))
        actual_json = dump(canonical(actual, candidate_start, candidate_end))
        errors = []
        for label, case in (("Bun", reference), ("candidate", actual)):
            if case.status != case.expected_status:
                errors.append(f"{label}: HTTP {case.status}, expected {case.expected_status}")
            errors.extend(f"{label}: {error}" for error in case.errors)
        if expected_json == actual_json and not errors:
            print(f"PASS {reference.name}")
            continue
        # a documented difference, explained in hub/PARITY.md
        if reference.known is not None:
            known += 1
            print(f"KNOWN {reference.name}: {reference.known}")
        else:
            failed += 1
            print(f"FAIL {reference.name}")
        for error in errors:
            print(f"  {error}")
        diff = list(unified_diff(
            expected_json.splitlines(), actual_json.splitlines(), "Bun", "candidate", n=2, lineterm="",
        ))
        # a known difference shows its first lines only
        shown = diff[:12] if reference.known is not None else diff
        for line in shown:
            print(line)
        if len(shown) < len(diff):
            print(f"  ... {len(diff) - len(shown)} more diff lines")
    print(f"{len(bun_cases) - failed - known}/{len(bun_cases)} cases passed, {known} known differences")
    return failed == 0


def main() -> int:
    parser = argparse.ArgumentParser(
        description="Compare Bun and Rust hub HTTPS APIs on isolated PostgreSQL databases.",
    )
    parser.add_argument("--baseline", required=True, help="Bun server command, from a checkout that still has hub/api")
    parser.add_argument("--candidate", default="./target/debug/trame-hub", help="candidate server command")
    parser.add_argument(
        "--candidate-mint", help="candidate token mint command (defaults to appending 'token mint' to --candidate)",
    )
    args = parser.parse_args()
    pg_bin = Path(os.environ.get("TRAME_PG_BIN", str(ROOT / ".scratch/package/pg/usr/lib/postgresql/18/bin")))
    protocol = get_protocol()
    baseline_command = shlex.split(args.baseline)
    candidate_command = shlex.split(args.candidate)
    candidate_mint = shlex.split(args.candidate_mint) if args.candidate_mint else [*candidate_command, "token", "mint"]

    with tempfile.TemporaryDirectory(prefix="trame-hub-parity-") as directory, ExitStack() as stack:
        work = Path(directory)
        base_url = postgres(stack, work, pg_bin)
        paths = certificate(work)
        psql = pg_bin / "psql"
        bun = boot_hub(
            stack, work, base_url, psql, "bun", baseline_command, [*baseline_command, "mint"],
            [*baseline_command, "invite"], paths, protocol,
        )
        candidate = boot_hub(
            stack, work, base_url, psql, "candidate", candidate_command, candidate_mint,
            [*candidate_command, "invite"], paths, protocol,
        )
        return 0 if compare(exercise(*bun), exercise(*candidate)) else 1


if __name__ == "__main__":
    try:
        sys.exit(main())
    except (RuntimeError, OSError, subprocess.TimeoutExpired) as error:
        sys.exit(str(error))
