# SPDX-License-Identifier: MIT
"""Zero-LLM MobileWorld agent for the harness smoke run.

It calls no model and finishes on its first step, so a task scores 0 by design.
What the smoke run proves is that the container booted, the task initialised,
the evaluator ran and a result file was written. No API key is needed.
"""

from typing import Any

from mobile_world.agents.base import BaseAgent
from mobile_world.runtime.utils.models import JSONAction


class OdrSmokeAgent(BaseAgent):
    def __init__(self, *args: Any, **kwargs: Any):
        super().__init__(*args, **kwargs)

    def predict(self, observation: dict[str, Any]) -> tuple[str, JSONAction]:
        size = getattr(observation.get("screenshot"), "size", None)
        return f"smoke: screenshot size {size}, finishing without a model", JSONAction(action_type="finished")

    def reset(self) -> None:
        pass
