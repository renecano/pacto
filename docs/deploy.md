# Despliegue y publicación

Pacto se despliega como **un solo servicio**: una imagen Docker con el servidor (API + WebSocket) que también sirve el dashboard estático. La base de datos es libSQL: un archivo local para desarrollo o self-hosting, y Turso en producción. El CLI se publica en npm como `pacto-agents`.

Todo lo de abajo ya está automatizado en `.github/workflows/`. Lo único que falta son tus credenciales; cada paso dice exactamente qué ejecutar.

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

El workflow `release-cli.yml` se dispara con un tag `cli-v<versión>`. Repite lint, typecheck, tests, build y el flujo de punta a punta con el tarball empaquetado, y publica **ese mismo tarball** con provenance.

**Primera publicación.** Un paquete nuevo todavía no puede tener Trusted Publishing, así que la primera vez se usa un token:

1. En npmjs.com → Access Tokens → _Generate New Token_ → _Granular_, con permiso de lectura y escritura y expiración corta.
2. `gh secret set NPM_TOKEN --env npm` y pega el token.
3. `git tag cli-v0.1.0 && git push origin cli-v0.1.0`.

**Después (sin tokens guardados).** En npmjs.com → `pacto-agents` → Settings → _Trusted Publisher_ → GitHub Actions, con `renecano/pacto`, el workflow `release-cli.yml` y el environment `npm`. Luego borra el secreto: `gh secret delete NPM_TOKEN --env npm`. Las siguientes versiones se publican por OIDC, solo con el tag.

## Self-hosting con Docker

```sh
docker build -t pacto .
docker run -d -p 8080:8080 -v pacto-data:/data pacto
# → http://localhost:8080 (dashboard) · base de datos en el volumen pacto-data
```

Para producción detrás de un proxy, sirve el puerto 8080 con TLS. Los clientes usan `wss://` para el WebSocket en `/ws`.
