"""Run with PYTHONPATH=source python -m unittest test_adapter in a prepared directory."""
import os
import secrets
import tempfile
import unittest
from pathlib import Path
from unittest.mock import AsyncMock, patch

from fastapi.testclient import TestClient


class AdapterTest(unittest.TestCase):
    def test_summary(self):
        with tempfile.TemporaryDirectory() as tmp:
            env = Path(tmp) / ".env"
            key = secrets.token_hex(32)
            env.write_text(f"PANEL_DOMAIN=deck.example.org\nSHAPER_ENABLED=false\nDB_PATH={tmp}/test.db\nSUB_DOMAIN=sub.example.org\n")
            with patch.dict(os.environ, ENV_FILE=str(env), WARDDECK_KEY=key):
                from wardwave import app, settings
                from app.db import get_db
                with TestClient(app, base_url="https://deck.example.org") as client:
                    url = "/api/wardwave/summary"
                    headers = {"X-Wardwave-Key": key}
                    self.assertEqual(client.get(url).status_code, 403)
                    self.assertEqual(client.get(url, headers={"X-Wardwave-Key": "x"}).status_code, 403)
                    self.assertFalse(client.get(url, headers=headers).json()["ready"])
                    self.assertEqual(client.get("/").status_code, 200)
                    self.assertEqual(client.get("/api/bans").status_code, 401)
                    self.assertEqual(client.get("https://old.example.org/").status_code, 404)
                    setup = client.post("/api/setup", json=dict(code=settings.setup_token,
                        username="tester", password=secrets.token_hex(16)))
                    self.assertEqual(setup.status_code, 200)
                    ban = client.post("/api/bans", json={"kind": "hwid", "value": "test-device-123"})
                    self.assertEqual(ban.status_code, 200)
                    blocked = client.get("https://sub.example.org/abcdef123", headers={"x-hwid": "test-device-123"})
                    self.assertEqual(blocked.status_code, 200)
                    async def policies():
                        from app import quota, shaper
                        rule = dict(id=90, name="test", node_uuids='["a","b"]', limit_bytes=100,
                                    full_squad="full", fallback_squad="fallback", write_desc=0, mode="active")
                        user = dict(id=7, username="tester", activeInternalSquads=["full", "other"])
                        with patch.object(quota, "rw", new=AsyncMock()) as api:
                            api.users_all.return_value = [user]
                            api.node_users_usage.return_value = {"tester": 50}
                            dry = await quota.run_rule(rule, force_dry=True)
                            self.assertEqual(dry["would_move"], ["tester"])
                            api.user_update.assert_not_called()
                            await quota.run_rule(rule)
                            api.user_update.assert_awaited_once_with(
                                {"id": 7, "activeInternalSquads": ["other", "fallback"]})
                            user["activeInternalSquads"] = ["other", "fallback"]
                            rule["limit_bytes"] = 101
                            await quota.run_rule(rule)
                            api.user_update.assert_awaited_with(
                                {"id": 7, "activeInternalSquads": ["other", "full"]})
                        personal = dict(nodes=["a"], mode="limit", down_kbit=512, up_kbit=128)
                        plan = shaper.plan_user(user, [], personal, {}, 0)
                        self.assertEqual(shaper.limit_for(plan, "a"), (512, 128, "user"))
                        self.assertIsNone(shaper.limit_for(plan, "b"))
                    client.portal.call(policies)
                    async def seed():
                        db = await get_db()
                        await db.executescript("""
                            INSERT INTO quota_rules(mode) VALUES ('active'), ('dry');
                            INSERT INTO quota_users(rule_id,user_id,moved) VALUES (1,1,1),(2,1,1);
                            INSERT INTO shaper_users(user_id,until) VALUES (1,1),(2,NULL);
                            INSERT INTO shaper_rules(mode,enabled) VALUES ('active',0),('active',1);
                            INSERT INTO automations(mode) VALUES ('active');
                        """)
                        await db.commit()
                    client.portal.call(seed)
                    self.assertEqual(client.get(url, headers=headers).json(), dict(
                        quotas=1, moved=1, speed=1, limits=1, bans=1, automations=1,
                        ready=False, shaping=False))
                    bid = client.get("/api/bans").json()["bans"][0]["id"]
                    self.assertEqual(client.delete(f"/api/bans/{bid}").status_code, 200)
                    self.assertEqual(client.get(url, headers=headers).json()["bans"], 0)
