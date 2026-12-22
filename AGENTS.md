# Правила проекта IndigoSmart

## GitHub: только аккаунт n1ghtmare-dev

Вся работа с этим репозиторием идёт исключительно от `n1ghtmare-dev`: коммиты, пуши, pull request, issue, запросы через `gh`.

- Автор коммитов: `n1ghtmare-dev <oboev3691@gmail.com>`.
- Перед пушем и любой записью в GitHub проверь:
  - `git config user.name` и `git config user.email` соответствуют автору выше;
  - `git config --get-all credential.https://github.com.username`: последнее значение `n1ghtmare-dev`;
  - `git config --get-all credential.https://github.com.helper`: последнее значение `manager`.
- `git push` запускай как обычно: Git Credential Manager сам берёт токен `n1ghtmare-dev`. Активный аккаунт `gh` на пуш не влияет.
- В `gh` на этой машине активен `djdes`, так и должно быть: не переключай его через `gh auth switch`. Для этого проекта передавай аккаунт на одну команду: `GH_TOKEN="$(gh auth token --user n1ghtmare-dev)" gh ...`.
- Ничего не записывай в этот репозиторий от `djdes`. Если вход под `n1ghtmare-dev` не настроен или токен не принимается, остановись и скажи об этом пользователю.
- Токены не записывай в файлы репозитория, URL remote и сообщения коммитов.
