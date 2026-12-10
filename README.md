# LibreHost

Panel web autoalojado en Node.js para administrar servidores de Minecraft y túneles Playit.gg desde Android (Termux).

## 1. Instalar dependencias en un Termux nuevo

Instalar **Termux** desde F-Droid o GitHub Releases y ejecutar:

```bash
pkg update -y && pkg upgrade -y
pkg install -y git nodejs openjdk-21 curl zip unzip proot
```

## 2. Descargar y vincular Playit.gg

LibreHost busca el binario en la carpeta principal (`~/`):

```bash
cd ~
curl -L "[https://github.com/playit-cloud/playit-agent/releases/latest/download/playit-linux-aarch64](https://github.com/playit-cloud/playit-agent/releases/latest/download/playit-linux-aarch64)" -o playit-linux-aarch64
chmod +x playit-linux-aarch64
termux-chroot ./playit-linux-aarch64
```

1. Abrir el enlace `https://playit.gg/claim/...` que aparece en consola y vincular el agente.
2. En la web de Playit, crear un túnel **Minecraft Java** apuntando a `127.0.0.1:25565`.
3. Copiar el **Secret Key** del agente y el dominio público asignado (ej. `xxxx.tun.ply.gg`), y detener la prueba con `Ctrl + C`.

## 3. Clonar LibreHost e instalar librerías

```bash
git clone [https://github.com/Vicente81110/Librehost-McServer.git](https://github.com/Vicente81110/Librehost-McServer.git) ~/Librehost-McServer
cd ~/Librehost-McServer
npm install
```

## 4. Configurar credenciales y arrancar

1. Crear el archivo de configuración local a partir de la plantilla:
   ```bash
   cp config.example.json config.json
   nano config.json
   ```
   Pegar tu `playitSecret` y tu `tunnelDomain`, guardar con `Ctrl + O`, `Enter`, y salir con `Ctrl + X`.

2. Evitar que Android suspenda Termux e iniciar el panel:
   ```bash
   termux-wake-lock
   npm start
   ```

3. Abrir en el navegador:
   * **Desde el mismo teléfono:** `http://localhost:8080`
   * **Desde otro dispositivo en el mismo Wi-Fi:** `http://IP_DEL_TELEFONO:8080`
