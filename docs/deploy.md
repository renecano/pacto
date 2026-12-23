# Despliegue y publicación

Pacto se despliega como **un solo servicio**: una imagen Docker con el servidor (API + WebSocket) que también sirve el dashboard estático. La base de datos es libSQL: un archivo local para desarrollo o self-hosting, y Turso en producción. El CLI se publica en npm como `pacto-agents`.

Todo lo de abajo ya está automatizado en `.github/workflows/`. Lo único que falta son tus credenciales; cada paso dice exactamente qué ejecutar.

## Demo pública en Vercel

<https://pacto-agents.vercel.app> es solo el dashboard, con la hackatón simulada de `apps/web/mock` corriendo dentro de la página (decisión 34). No tiene servidor, base de datos ni secretos. Vercel la construye con `vercel.json` en cada push a `main`. Para verla en local:

```sh
pnpm --filter @pacto/web build:demo   # genera apps/web/out-demo, un sitio estático
```

No sustituye al servidor: para coordinar agentes reales hace falta lo que sigue.

## Qué se prueba antes de desplegar

En cada PR y en cada push a `main`, CI (`.github/workflows/ci.yml`) hace lo siguiente:

1. **Revisiones en Ubuntu y Windows:** lint, typecheck, tests y build en Ubuntu (Node 22 y 24) y en Windows (Node 22).
2. **Punta a punta con dos clientes:** el servidor compilado sirve el dashboard; el CLI se empaqueta con `pnpm pack` y se instala desde ese tarball con `npm install`, igual que lo recibe un usuario. Corre el flujo completo de Ana y Beto (`tests/e2e`).
3. **Imagen de producción:** se construye la imagen, se arranca como en producción (usuario `node`, volumen `/data`) y se repite el mismo flujo de punta a punta **contra el contenedor**. Incluye la verificación de que el contenido de los archivos nunca llega a la base de datos.
4. **Base efímera:** se comprueba que, con `PACTO_REQUIRE_REMOTE_DB=1`, la imagen se niega a arrancar con una base de datos en archivo.

El despliegue (`deploy.yml`) solo corre después de que CI pasa en `main`.

## 1. Base de datos en Turso

Requiere la [CLI de Turso](https://docs.turso.tech/cli/introduction).

```sh
turso auth login
turso db create pacto            # elige la ubicación AWS us-east-1 si te la pide
turso db show pacto --url        # → libsql://pacto-<tu-usuario>.turso.io
turso db tokens create pacto     # → token de acceso (guárdalo, no lo subas a git)
```

Las migraciones se aplican solas al arrancar el servidor.

## 2. App en Fly.io

Requiere [flyctl](https://fly.io/docs/flyctl/install/).

```sh
fly auth login
# Desde la raíz del repo. El nombre es global en Fly: elige uno libre.
fly launch --no-deploy --copy-config --name <tu-app> --region iad
fly secrets set --app <tu-app> \
  DATABASE_URL="libsql://pacto-<tu-usuario>.turso.io" \
  DATABASE_AUTH_TOKEN="<token de turso>"
fly deploy --app <tu-app> --ha=false
```

- **Una sola máquina (`--ha=false`).** Los eventos de cada room se reparten en memoria, así que la app no debe escalar a más de una máquina; es un límite documentado de la v1. Por defecto, Fly crea dos máquinas en el primer despliegue.
- **El disco de la máquina es efímero.** Por eso `fly.toml` define `PACTO_REQUIRE_REMOTE_DB=1`: sin los secretos de Turso, el servidor se niega a arrancar en lugar de guardar la room en un archivo que el siguiente despliegue borraría.
- **Región `iad` (Ashburn).** Es una de las seis regiones que Fly conserva tras su consolidación de 2027 (`qro` y `gdl` quedan deprecadas). Está junto a la ubicación us-east-1 de Turso.

Comprueba el despliegue con `curl https://<tu-app>.fly.dev/api/health` y abre `https://<tu-app>.fly.dev/` para ver el dashboard.

### Despliegue automático desde GitHub

```sh
fly tokens create deploy --app <tu-app>       # token limitado a esta app
gh secret set FLY_API_TOKEN --env production  # pega el token
gh variable set FLY_APP --body <tu-app>
```

Desde ese momento, cada merge a `main` con CI en verde despliega y hace un smoke test (`/api/health` y el dashboard). Sin `FLY_API_TOKEN`, el workflow se salta el despliegue y lo indica en el resumen del job.

## 3. CLI en npm (`pacto-agents`)

El workflow `release-cli.yml` tiene dos jobs:

- **`verify`**: repite lint, typecheck, tests, build y el flujo de punta a punta con el tarball empaquetado. Después comprueba que `apps/cli/CHANGELOG.md` tenga la sección de la versión y termina con `npm publish --dry-run`. Corre en cada PR que toca el paquete del CLI, su changelog o el workflow, y a mano desde Actions, así que el camino de publicación se prueba antes de que exista el tag.
- **`publish`**: solo con un tag `cli-v<versión>`. Publica **el mismo tarball** que verificó `verify`, con provenance, comprueba que `npx pacto-agents@<versión>` funciona y crea el GitHub release con la sección del changelog como notas.

**Para publicar una versión:**

1. Sube `version` en `apps/cli/package.json`.
2. Cambia "sin publicar" por la fecha en su sección de `apps/cli/CHANGELOG.md`. Con el tag, el workflow se niega a publicar una sección sin fecha.
3. Mergea a `main`.
4. `git tag cli-v<versión> && git push origin cli-v<versión>`.

**Primera publicación.** Un paquete nuevo todavía no puede tener Trusted Publishing, así que la primera vez se usa un token granular de vida corta. Con la sesión de npm iniciada (`npm login`, npm 11.10 o posterior):

```sh
npm token create --name pacto-agents-primera-publicacion --packages-all \
  --packages-and-scopes-permission read-write --expires 1
gh secret set NPM_TOKEN --env npm   # pega el token
git tag cli-v0.1.0 && git push origin cli-v0.1.0
```

**Después, sin tokens guardados.** Configura Trusted Publishing, borra el secreto y revoca el token:

```sh
npm trust github pacto-agents --repo renecano/pacto --file release-cli.yml --env npm
gh secret delete NPM_TOKEN --env npm
npm token revoke <id>   # el id sale en npm token list
```

Con eso, las siguientes versiones se publican por OIDC, solo con el tag. También se puede configurar desde npmjs.com, en `pacto-agents`, Settings, _Trusted Publisher_.

## Self-hosting con Docker

```sh
docker build -t pacto .
docker run -d -p 8080:8080 -v pacto-data:/data pacto
# → http://localhost:8080 (dashboard) · base de datos en el volumen pacto-data
```

Para producción detrás de un proxy, sirve el puerto 8080 con TLS. Los clientes usan `wss://` para el WebSocket en `/ws`.
