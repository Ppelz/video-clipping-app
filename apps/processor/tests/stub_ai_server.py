"""A stand-in for the transcription and language model APIs, for end-to-end tests only.

    python tests/stub_ai_server.py 8765

It speaks the OpenAI-compatible dialect (``LLM_PROVIDER=openai``), answers instantly and
costs nothing. Its answers are canned, so it can check the plumbing (queue, storage, database,
screens) but says nothing about the quality of real suggestions.

Point the processor at it with model names that start with ``stub-``; the web integration
tests only run against such models, so they can never spend real money.

    POST /__mode  {"moments": 200 | 401 | 503}   changes how moment detection answers
    GET  /__calls                                 how many calls of each kind were made
"""

import json
import re
import sys
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any

SPOKEN = [
    "Why do most products fail?",
    "Nobody asked for them.",
    "We learned this the hard way last spring.",
    "Our launch had exactly zero customers.",
    "So now we sell before we build.",
    "That single change saved the company.",
    "Here is how you can do the same thing.",
    "Start by asking ten people for money.",
]
SECONDS_EACH = 4.0
RATINGS = ("hook", "emotion", "information", "story", "standalone", "retention", "visual")

state: dict[str, Any] = {"moments": 200, "calls": {"transcription": 0, "vision": 0, "moments": 0}}


def transcription() -> dict[str, Any]:
    segments: list[dict[str, Any]] = []
    words: list[dict[str, Any]] = []
    for number, text in enumerate(SPOKEN):
        start = number * SECONDS_EACH
        segments.append(
            {"start": start, "end": start + 3.5, "text": f" {text}", "avg_logprob": -0.1}
        )
        tokens = text.split()
        step = 3.5 / len(tokens)
        words += [
            {"word": t.strip(".?"), "start": start + i * step, "end": start + (i + 1) * step}
            for i, t in enumerate(tokens)
        ]
    return {"language": "english", "segments": segments, "words": words}


def clip(first: int, last: int, value: int) -> dict[str, Any]:
    return {
        "start_sentence": first,
        "end_sentence": last,
        "title": f"Stub clip {first} to {last}",
        "hook": "A question that makes you want the answer",
        "opening_text": "Why do products fail?",
        "category": "Story",
        "reason": "It sets up a problem and pays it off.",
        "scores": dict.fromkeys(RATINGS, value),
        "needs_context": False,
        "context_note": "",
    }


def chat_answer(body: dict[str, Any]) -> tuple[int, dict[str, Any]]:
    content = body["messages"][1]["content"]
    if isinstance(content, list) and any(part.get("type") == "image_url" for part in content):
        state["calls"]["vision"] += 1
        count = sum(part.get("type") == "image_url" for part in content)
        answer: dict[str, Any] = {
            "frames": [
                {
                    "frame": n,
                    "description": "A test pattern.",
                    "on_screen_text": "",
                    "visual_interest": 3,
                    "new_scene": False,
                    "speaker_change": False,
                }
                for n in range(1, count + 1)
            ]
        }
    else:
        state["calls"]["moments"] += 1
        if state["moments"] != 200:
            return int(state["moments"]), {"error": "stub failure"}
        text = content if isinstance(content, str) else " ".join(p.get("text", "") for p in content)
        # Only the sentences actually shown can be chosen.
        shown = sorted({int(n) for n in re.findall(r"^\[(\d+)\] ", text, flags=re.M)})
        last = max(shown, default=-1)
        picks = [(0, 3, 9), (4, 7, 7), (2, 5, 6)]
        answer = {"clips": [clip(a, b, v) for a, b, v in picks if b <= last]}
    return 200, {
        "choices": [{"message": {"content": json.dumps(answer)}}],
        "usage": {"prompt_tokens": 1000, "completion_tokens": 200},
    }


class Handler(BaseHTTPRequestHandler):
    def _send(self, status: int, body: dict[str, Any]) -> None:
        data = json.dumps(body).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def _body(self) -> bytes:
        return self.rfile.read(int(self.headers.get("Content-Length", 0)))

    def do_GET(self) -> None:
        if self.path == "/__calls":
            self._send(200, state["calls"])
        else:
            self._send(404, {"error": "not found"})

    def do_POST(self) -> None:
        raw = self._body()
        if self.path.endswith("/audio/transcriptions"):
            state["calls"]["transcription"] += 1
            self._send(200, transcription())
        elif self.path.endswith("/chat/completions"):
            status, body = chat_answer(json.loads(raw))
            self._send(status, body)
        elif self.path == "/__mode":
            state["moments"] = int(json.loads(raw)["moments"])
            self._send(200, {"moments": state["moments"]})
        else:
            self._send(404, {"error": "not found"})

    def log_message(self, format: str, *args: object) -> None:
        pass


if __name__ == "__main__":
    port = int(sys.argv[1]) if len(sys.argv) > 1 else 8765
    ThreadingHTTPServer(("127.0.0.1", port), Handler).serve_forever()
