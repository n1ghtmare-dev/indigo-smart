"""Проверка кода панели по реальному файлу, а не по тексту адреса.

Запуск на сервере: python3 install_guard.py <каталог с main.py> [--check]. Печатает changed или same.
Перед правкой сохраняет main.py.before-guard, чтобы можно было откатиться.
"""
import ast
import shutil
import sys
from pathlib import Path

OLD = '''        return True
    return path.startswith(PROTECTED_PREFIXES)
'''
NEW = '''        return True
    if path.startswith(PROTECTED_PREFIXES):
        return True
    # Тот же способ поиска файла, что и в serve_static: решает файл, а не запись адреса.
    try:
        root = FRONTEND_DIR.resolve()
        target = (FRONTEND_DIR / path[1:]).resolve()
    except (OSError, ValueError, RuntimeError):
        return True
    if target != root and root not in target.parents:
        return False
    parts = target.relative_to(root).parts
    return parts in ((), ("index.html",)) or parts[0] == "plans"
'''

main = Path(sys.argv[1]) / "main.py"
source = main.read_text("utf-8")
if NEW in source:
    print("same")
    sys.exit()
if source.count(OLD) != 1 or "FRONTEND_DIR = Path(" not in source:
    sys.exit("main.py выглядит иначе, чем ожидалось: правку не вношу")
patched = source.replace(OLD, NEW)
ast.parse(patched)
if "--check" not in sys.argv:
    shutil.copy2(main, main.with_name("main.py.before-guard"))
    main.write_text(patched, "utf-8")
print("changed")
