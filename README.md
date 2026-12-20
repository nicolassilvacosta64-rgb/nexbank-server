# NexBank Server

Servidor + site + banco (arquivo JSON) para conta na nuvem.

## Render (gratuito)

1. Crie conta em https://render.com
2. **New +** → **Web Service**
3. Conecte um repositório Git com esta pasta **ou** faça deploy manual:
   - Em "Deploy an existing image from a registry" não precisa
   - Melhor: suba esta pasta no GitHub e conecte o repo
4. Configurações:
   - **Runtime:** Node
   - **Build Command:** (deixe vazio) ou `echo ok`
   - **Start Command:** `node server.js`
   - **Instance type:** Free
5. Depois do deploy, copie a URL (ex: `https://nexbank-xxxx.onrender.com`)
6. No app (`public/app.js`), troque:
   ```js
   const CLOUD_HOST = 'https://SUA-URL.onrender.com';
   ```
7. Gere o APK de novo com esse `app.js`.

### Variáveis opcionais
- `PORT` — o Render define sozinho
- `JWT_SECRET` — defina um texto secreto longo (recomendado)

## Local
```bash
node server.js
```
Abre em http://localhost:8787

## API
- POST /api/auth/register
- POST /api/auth/login
- GET  /api/auth/me
- POST /api/auth/send-code
- POST /api/auth/verify-code
- POST /api/auth/forgot
- POST /api/auth/reset
- GET/PUT /api/data
- GET /api/health

Dados em `data/db.json` (no plano free do Render o disco pode reiniciar; para produção use um disco persistente).
