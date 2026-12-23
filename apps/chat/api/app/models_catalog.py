"""Каталог профилей моделей для `GET /api/models`."""

from app.schemas import ModelCatalog, ModelProfile

MODEL_CATALOG = ModelCatalog(
    items=[
        ModelProfile(
            id="claude-haiku-5-5",
            provider="anthropic",
            label="Claude Haiku 5.5",
            kind="text",
            selectable=True,
        ),
        ModelProfile(
            id="claude-sonnet-5-6",
            provider="anthropic",
            label="Claude Sonnet 5.6",
            kind="text",
            selectable=True,
        ),
        ModelProfile(
            id="gpt-6-luna", provider="openai", label="GPT-6 Luna", kind="text", selectable=True
        ),
        ModelProfile(
            id="gpt-6.2-sol", provider="openai", label="GPT-6.2 Sol", kind="text", selectable=True
        ),
        ModelProfile(
            id="gpt-6.1-terra", provider="openai", label="GPT-6.1 Terra", kind="text", selectable=True
        ),
        ModelProfile(
            id="gpt-image-2.6-flare",
            provider="openai",
            label="GPT Image 2.6 Flare",
            kind="image",
            selectable=False,
        ),
    ]
)
