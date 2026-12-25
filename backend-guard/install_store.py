"""Подключает media_store к main.py бэкенда сайта. Повторный запуск ничего не меняет.

Запуск на сервере: python3 install_store.py <каталог с main.py>. Печатает changed или same.
Перед правкой сохраняет main.py.before-store, чтобы можно было откатиться.
"""
import ast
import shutil
import sys
from pathlib import Path

MARK = 'API_PREFIX = "/api"\n'
V1 = "from media_store import router as media_router  # вкладка «Аккаунты» в /plans/media/\napp.include_router(media_router)\n\n"
LINES = "from media_store import FreshPages, router as media_router  # вкладка «Аккаунты» и свежие страницы /plans/\napp.include_router(media_router)\napp.add_middleware(FreshPages)\n\n"

folder = Path(sys.argv[1])
main, target = folder / "main.py", folder / "media_store.py"
source = main.read_text("utf-8")
module = Path(__file__).with_name("media_store.py").read_text("utf-8")
ast.parse(module)
patched = source
if source.count(V1) == 1:
    patched = source.replace(V1, LINES)
    ast.parse(patched)
elif LINES not in source:
    if source.count(MARK) != 1 or "media_store" in source:
        sys.exit("main.py выглядит иначе, чем ожидалось: правку не вношу")
    patched = source.replace(MARK, LINES + MARK)
    ast.parse(patched)
if patched == source and target.is_file() and target.read_text("utf-8") == module:
    print("same")
    sys.exit()
shutil.copy2(main, main.with_name("main.py.before-store"))
target.write_text(module, "utf-8")
main.write_text(patched, "utf-8")
print("changed")
