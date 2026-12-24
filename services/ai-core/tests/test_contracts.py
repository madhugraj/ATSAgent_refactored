"""Each contract sample is accepted by the generated model and comes back unchanged."""

from __future__ import annotations

import json
import re
from pathlib import Path

import pytest
from pydantic import BaseModel

from app.contracts_gen import providers_contract as contract

GOLDEN = Path(__file__).resolve().parent / "golden"
MODELS = {
    name: model
    for name, model in vars(contract).items()
    if re.fullmatch(r"AiCore(Json|Agent|Embed|Transcribe|Models)(Request|Reply)", name)
}


def test_all_ten_contracts_are_here() -> None:
    assert len(MODELS) == 10


@pytest.mark.parametrize("name", MODELS)
def test_round_trip(name: str) -> None:
    model: type[BaseModel] = MODELS[name]
    file = re.sub(r"([a-z0-9])([A-Z])", r"\1-\2", name).lower()
    golden = json.loads((GOLDEN / f"{file}.json").read_text("utf-8"))
    assert model.model_validate(golden).model_dump(mode="json") == golden
