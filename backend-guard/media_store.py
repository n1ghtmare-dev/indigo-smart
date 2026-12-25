"""Хранилище вкладки «Аккаунты» медийного раздела: один JSON-файл вне docroot.

Адрес лежит под /plans/, поэтому его закрывает код панели. Логины и пароли приходят
сюда уже зашифрованными в браузере отдельным паролем, сервер их прочитать не может.
"""
import json
import os
import shutil
from pathlib import Path

from fastapi import APIRouter, Request, Response

FILE = Path(os.environ.get("MEDIA_STORE", "/var/www/indigosmart/data/media-store/accounts.json"))
MAX_BODY = 512 * 1024
NO_STORE = {"Cache-Control": "no-store"}
router = APIRouter()


class FreshPages:
    """Страницы панели и /plans/ браузер каждый раз сверяет с сервером, иначе он часами показывает старые."""

    def __init__(self, app):
        self.app = app

    async def __call__(self, scope, receive, send):
        path = scope.get("path", "")
        if scope["type"] != "http" or not (path == "/" or path.startswith("/plans/")):
            return await self.app(scope, receive, send)

        async def fresh(message):
            if message["type"] == "http.response.start":
                head = {k.lower(): v for k, v in message["headers"]}
                if head.get(b"content-type", b"").startswith(b"text/html") and b"cache-control" not in head:
                    message = {**message, "headers": [*message["headers"], (b"cache-control", b"no-cache")]}
            await send(message)

        await self.app(scope, receive, fresh)


def answer(status: int, data=None):
    body = b"" if data is None else json.dumps(data, ensure_ascii=False).encode("utf-8")
    return Response(body, status_code=status, media_type="application/json", headers=NO_STORE)


@router.get("/plans/media/api/accounts", include_in_schema=False)
async def load():
    return answer(200, json.loads(FILE.read_text("utf-8"))) if FILE.is_file() else answer(204)


@router.post("/plans/media/api/accounts", include_in_schema=False)
async def save(request: Request):
    # Чужой сайт не может послать такой тип без разрешения браузера.
    if request.headers.get("content-type", "").split(";")[0] != "application/json":
        return answer(415)
    if int(request.headers.get("content-length") or 0) > MAX_BODY:
        return answer(413)
    body = await request.body()
    if len(body) > MAX_BODY:
        return answer(413)
    try:
        data = json.loads(body)
        ok = isinstance(data["rev"], int) and isinstance(data["accounts"], list)
    except (ValueError, KeyError, TypeError):
        ok = False
    if not ok:
        return answer(400)
    rev = json.loads(FILE.read_text("utf-8"))["rev"] if FILE.is_file() else 0
    if data["rev"] != rev:
        return answer(409)  # другая вкладка успела раньше
    data["rev"] = rev + 1
    FILE.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    if FILE.is_file():
        shutil.copy2(FILE, FILE.with_suffix(f".{rev % 20}.bak"))  # 20 последних версий
    fresh = FILE.with_suffix(".new")
    fresh.write_text(json.dumps(data, ensure_ascii=False), "utf-8")
    fresh.chmod(0o600)
    fresh.replace(FILE)
    return answer(200, {"rev": data["rev"]})
