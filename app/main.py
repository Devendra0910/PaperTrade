from pathlib import Path

from fastapi import FastAPI, HTTPException
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel

from . import game

FRONTEND_DIR = Path(__file__).resolve().parent.parent / "frontend"

app = FastAPI(title="PaperTrade Replay Game")


class StrategyRequest(BaseModel):
    key: str
    params: dict[str, float] = {}


@app.post("/api/game/new")
def new_game():
    session = game.create_session()
    return session.state()


@app.get("/api/game/{session_id}/state")
def get_state(session_id: str):
    try:
        session = game.get_session(session_id)
    except KeyError:
        raise HTTPException(404, "Unknown session")
    return session.state()


@app.post("/api/game/{session_id}/backtest")
def preview_backtest(session_id: str, req: StrategyRequest):
    try:
        session = game.get_session(session_id)
    except KeyError:
        raise HTTPException(404, "Unknown session")
    try:
        return session.preview_backtest(req.key, req.params)
    except ValueError as exc:
        raise HTTPException(400, str(exc))


@app.post("/api/game/{session_id}/strategy")
def run_strategy(session_id: str, req: StrategyRequest):
    try:
        session = game.get_session(session_id)
    except KeyError:
        raise HTTPException(404, "Unknown session")
    try:
        session.run_strategy(req.key, req.params)
    except ValueError as exc:
        raise HTTPException(400, str(exc))
    return session.state()


app.mount("/", StaticFiles(directory=FRONTEND_DIR, html=True), name="frontend")
