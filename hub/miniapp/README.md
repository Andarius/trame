Read-only Telegram Mini App of due todos (`tramecli miniapp serve`), served at `/tg/`.

Run on linux-mini (needs `tramecli`, `connectors.env` with the bot token and chat id, hub settings):

1. Put the public hostname in a `.env` beside the compose file: `TRACKER_LINK_HOST=<YOUR_PUBLIC_HOST>`
2. Start it: `docker compose -f hub/miniapp/docker-compose.yml up -d`

Menu button (once, from the bot): `setChatMenuButton` with `menu_button` =
`{"type":"web_app","text":"Due","web_app":{"url":"https://<YOUR_PUBLIC_HOST>/tg/"}}`
(or BotFather: /setmenubutton).
