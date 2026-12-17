---
"@moonshot-ai/kap-server": minor
---

Add Web Push: `GET /api/v1/push/vapid-public-key`, `POST /api/v1/push/subscriptions`, and `DELETE /api/v1/push/subscriptions/{subscription_id}` store browser push subscriptions (persisted as `push-vapid.json` / `push-subscriptions.json` in the Kimi home, 0600) so the server can send an encrypted `turn`-completion, question, or approval notification via VAPID whenever no WebSocket client subscribes to that session. `GET /api/v1/meta` now advertises the `web_push` capability; gone subscriptions (`404`/`410`) are pruned automatically.
