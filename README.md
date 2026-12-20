# vibe-chat-app

Репозиторий публичного AI-чата на FastAPI, React и PostgreSQL. Приложение находится в каталоге `apps/chat`. Запуск, переменные окружения и деплой описаны в [README чата](apps/chat/README.md).

Правила работы с репозиторием общие с `vibe-studio`: [`vibe-studio/AGENTS.md`](https://github.com/SlavaPush/vibe-studio/blob/main/AGENTS.md). Если репозитории лежат рядом, это файл `../vibe-studio/AGENTS.md`.

## Состав

| Путь | Назначение |
|---|---|
| `apps/chat/` | Чат: API, интерфейс, контракт и образ Docker |
| `.github/workflows/ci.yml` | Проверки `chat-api`, `chat-web` и `chat-containers` для PR и `main` |
| `.github/workflows/factory-paths.yml` | Проверка `factory-paths` для веток фабрики `factory/*` |
| `.github/rulesets/main.json` | Правила ветки `main`. Все четыре проверки обязательны |
| `.github/CODEOWNERS` | Пути, изменения которых одобряет владелец |

## Проверки

Команды перечислены в [README чата](apps/chat/README.md#проверки). Тесты API очищают таблицы в базе из `TEST_DATABASE_URL`, поэтому для них нужна отдельная база.

## Проверка путей

Фабрика из репозитория `vibe-studio` создаёт в этом репозитории ветки `factory/*`. Проверка `factory-paths` сверяет изменённые в них пути с политикой фабрики.

Скрипт проверки и политику workflow берёт из `vibe-studio` по полному SHA в поле `ref`. Ветку PR он читает только как данные Git и её код не выполняет. После изменения `apps/factory/policies/paths.yaml` или кода проверки в `vibe-studio` нужно обновить этот SHA.

## История

Чат выделен из `vibe-studio` на commit [`b23d73f`](https://github.com/SlavaPush/vibe-studio/commit/b23d73feb3656e3bad826a4e6bb68e03506272be). Авторы и даты commit сохранены, SHA изменились. Номера вида `#29` в перенесённых commit относятся к PR в `vibe-studio`.

## Лицензия

MIT, см. [`LICENSE`](LICENSE).
