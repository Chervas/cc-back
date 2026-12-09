# Registro de carga del host CRM/DEV

Una unidad independiente toma muestras al cambiar el minuto. Persiste archivos horarios mediante sustitución atómica y recorta también la hora del límite de 24 horas. Al arrancar elimina las muestras caducadas. El socket recibe únicamente el servicio, una categoría cerrada de ruta, estado HTTP y dos duraciones. La política de logs que ya exista a nivel de location en Nginx prevalece sobre la recogida HTTP general.

## Instalación en Ubuntu

Desde esta carpeta y con la configuración del host revisada:

```bash
sudo install -d -m 0755 /etc/sysusers.d /usr/local/lib/clinicaclick-host-load
sudo install -m 0644 sysusers.conf /etc/sysusers.d/clinicaclick-host-load.conf
sudo systemd-sysusers /etc/sysusers.d/clinicaclick-host-load.conf
sudo install -m 0644 collector.py /usr/local/lib/clinicaclick-host-load/
sudo install -m 0644 clinicaclick-host-load.{socket,service} /etc/systemd/system/
sudo install -d -o cc-host-load -g cc-host-load -m 0750 /var/lib/clinicaclick-host-load
sudo setfacl -m u:ubuntu:rx,u:clinicaclick-dev:rx,d:u:ubuntu:rX,d:u:clinicaclick-dev:rX /var/lib/clinicaclick-host-load
sudo systemctl daemon-reload
sudo systemctl enable --now clinicaclick-host-load.socket clinicaclick-host-load.service
sudo install -m 0644 nginx.conf /etc/nginx/conf.d/clinicaclick-host-load.conf
sudo nginx -t && sudo systemctl reload nginx
```

Para actualizar el colector, instalar el script y reiniciar únicamente su unidad service mientras el socket sigue activo. Para retirarlo, retirar primero su fragmento de Nginx, validar y recargar Nginx, después desactivar ambas unidades. El directorio privado contiene los datos de las últimas 24 horas.

## Interpretación

La CPU del host excluye la espera de I/O. La CPU de un proceso se expresa respecto de un núcleo. La espera de memoria y de disco mide la fracción del minuto durante la cual alguna tarea estuvo bloqueada por ese recurso (PSI). La memoria disponible incluye caché recuperable. La actividad de disco mide los sectores transferidos por la partición raíz. Los procesos son los cinco mayores por memoria residente más los cinco mayores por CPU durante el intervalo.

El minuto identifica el final del intervalo medido. Las peticiones se contabilizan al terminar. La latencia de Nginx incluye al cliente. La columna de backend incluye únicamente peticiones con una duración individual de upstream. Los 504 también se incluyen entre los errores 5xx. El detalle se agrupa por servicio y ruta sin registrar identificadores, direcciones IP, cabeceras, parámetros ni argumentos de procesos. Una muestra parcial y una interrupción de la serie se distinguen de un minuto completo con cero solicitudes. El registro no mide sentencias SQL.

Comprobar el servicio, ver la última muestra desde Ajustes y verificar que el usuario de cada runtime puede leer, pero no escribir, un archivo horario. Pruebas aisladas:

```bash
python3 -B -m unittest -v test_collector.py
node --test ../../src/scripts/tests/host_load.test.js
```
