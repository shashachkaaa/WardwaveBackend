"""Wardwave adapter for the pinned RemnaDeck release. No admin credentials cross origins."""
import os
import secrets
from contextlib import asynccontextmanager

from fastapi import FastAPI, Header, HTTPException, Request, Response

from app import automations, bans, shaper
from app.config import settings
from app.db import get_db
from app.main import app as deck, lifespan as deck_lifespan


@asynccontextmanager
async def lifespan(_):
    async with deck_lifespan(deck):
        await bans.db_ready()
        await automations.db_ready()
        await shaper.db_ready()
        yield


app = FastAPI(lifespan=lifespan, openapi_url=None)


@app.middleware("http")
async def restrict_hosts(request: Request, call_next):
    # A stale public DNS/proxy entry must never fall back to the admin UI.
    if request.url.path != "/api/wardwave/summary":
        host = request.url.hostname
        if not host or host not in {settings.panel_domain, settings.sub_domain, settings.status_domain}:
            return Response(status_code=404)
    return await call_next(request)


@app.get("/api/wardwave/summary")
async def summary(response: Response, x_wardwave_key: str = Header("")):
    key = os.environ.get("WARDDECK_KEY", "")
    if len(key) < 32 or not secrets.compare_digest(key.encode(), x_wardwave_key.encode()):
        raise HTTPException(403)
    response.headers["Cache-Control"] = "no-store"
    db = await get_db()
    async with db.execute("""
        SELECT
          (SELECT count(*) FROM quota_rules WHERE enabled=1 AND mode='active') AS quotas,
          (SELECT count(DISTINCT user_id) FROM quota_users WHERE moved=1) AS moved,
          (SELECT count(*) FROM shaper_rules WHERE enabled=1 AND mode='active') AS speed,
          (SELECT count(*) FROM shaper_users WHERE mode='limit'
              AND (until IS NULL OR until=0 OR until>unixepoch())) AS limits,
          (SELECT count(*) FROM bans) AS bans,
          (SELECT count(*) FROM automations WHERE enabled=1 AND mode='active') AS automations
    """) as cursor:
        return {**dict(await cursor.fetchone()), "shaping": settings.shaper_enabled,
                "ready": bool(settings.admin_ready and settings.rw_token)}


app.mount("/", deck)
