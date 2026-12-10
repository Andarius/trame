from datetime import date
from subprocess import Popen
from typing import Protocol, TypedDict, cast

from capture_workspace import Api, wait_for


class EditorDriver(Protocol):
    def hit(self, name: str, sidebar: bool = False) -> None: ...
    def key(self, key: str, *modifiers: str) -> None: ...
    def rects(self) -> dict[str, list[float]]: ...
    def type(self, text: str) -> None: ...


class Comment(TypedDict):
    id: str
    block_id: str
    resolved: bool


class Block(TypedDict):
    id: str
    text: str


class Page(TypedDict):
    id: str
    content: list[Block]


def verify_editor_contracts(driver: EditorDriver, app: Popen[bytes], api: Api, page_id: str, block_id: str) -> None:
    def comments() -> list[Comment]:
        return cast(list[Comment], api(f"/api/comments?page={page_id}"))

    note = next(comment for comment in comments() if comment["block_id"] == block_id and not comment["resolved"])
    control = "comment-resolve-" + note["id"]

    def status(resolved: bool) -> Comment | None:
        return next((comment for comment in comments()
                     if comment["id"] == note["id"] and comment["resolved"] == resolved), None)

    driver.hit(control)
    wait_for(app, "resolved comment in API", lambda: status(True))
    driver.hit("page-comments-resolved")
    driver.hit(control)
    wait_for(app, "reopened comment in API", lambda: status(False))

    fixtures = [
        {"id": "contract-many", "type": "text",
         "text": "```decision\nWhich regions?\nEU\nAsia\n{{trame:pick=many}}\n```"},
        {"id": "contract-fold", "type": "heading", "text": "{{fold}} Free-text decision"},
        {"id": "contract-free", "type": "text", "text": "```decision\nWhen should we meet?\n```"},
        {"id": "contract-table-fold", "type": "heading", "text": "{{fold}} Table editing"},
        {"id": "contract-table", "type": "text",
         "text": "| Name | Detail |\n| :--------- | ----------: |\n| Alpha | One |\n| Beta | Two |"},
    ]
    fixture_id = cast(Page, api("/api/pages", {"title": "Decision answers", "content": fixtures}))["id"]
    nav = "page-tree-" + fixture_id
    wait_for(app, "decision fixture in sidebar", lambda: driver.rects().get(nav))
    driver.hit(nav, sidebar=True)
    author = cast(dict[str, str], api("/api/identity")).get("name") or "me"
    day = date.today().isoformat()

    def saved_answer(block: str, answer: str) -> Block | None:
        blocks = cast(Page, api(f"/api/pages/{fixture_id}"))["content"]
        marks = [f"{{{{trame:{key}={value}}}}}" for key, value in
                 [("answer", answer), ("answered_by", author), ("completed_at", day)]]
        return next((candidate for candidate in blocks if candidate["id"] == block
                     and all(mark in candidate["text"] for mark in marks)), None)

    driver.hit("decision-0")
    driver.hit("decision-1")
    driver.hit("decision-answer-submit")
    wait_for(app, "multi-select decision marks", lambda: saved_answer("contract-many", "EU ; Asia"))
    driver.hit("fold-contract-fold")
    driver.hit("decision-answer-text")
    driver.type("Friday afternoon")
    driver.hit("decision-answer-submit")
    wait_for(app, "free-text decision marks", lambda: saved_answer("contract-free", "Friday afternoon"))
    print("API verified comment resolve and reopen, multi-select decision, and free-text decision", flush=True)
    verify_table(driver, app, api, fixture_id)
    driver.hit("page-tree-" + page_id, sidebar=True)


def verify_table(driver: EditorDriver, app: Popen[bytes], api: Api, fixture_id: str) -> None:
    def table() -> list[list[str]]:
        content = cast(Page, api(f"/api/pages/{fixture_id}"))["content"]
        source = next(block["text"] for block in content if block["id"] == "contract-table")
        return [[cell.strip() for cell in line.strip("|").split("|")] for line in source.splitlines()]

    def saved_rows(expected: list[list[str]]) -> bool | None:
        return True if table()[2:] == expected else None

    def saved_widths(left: int, right: int) -> bool | None:
        return True if table()[1] == [":" + "-" * left, "-" * right + ":"] else None

    driver.hit("fold-contract-table-fold")
    driver.hit("table-add-row")
    driver.hit("table-cell-input")
    driver.type("Gamma")
    driver.key("Tab")
    driver.type("Three")
    driver.key("Return")
    alpha, beta, gamma = ["Alpha", "One"], ["Beta", "Two"], ["Gamma", "Three"]
    wait_for(app, "table row added and edited across Tab", lambda: saved_rows([alpha, beta, gamma]))
    driver.hit("table-select-2")
    driver.key("Up")
    wait_for(app, "table selection moved up", lambda: saved_rows([alpha, gamma, beta]))
    driver.hit("table-delete-rows")
    wait_for(app, "selected row deleted", lambda: saved_rows([alpha, beta]))
    driver.hit("table-widths")
    driver.hit("table-column-widen-0")
    wait_for(app, "persisted column width", lambda: saved_widths(11, 10))
    driver.hit("table-widen")
    wait_for(app, "persisted table width", lambda: saved_widths(13, 12))
    print("API verified table row insertion, Tab and Enter, reorder, delete, and width changes", flush=True)
