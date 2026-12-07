# Consent Mode de CookieYes heredado en BS Capilar

Las páginas de campaña y `/pedir-cita/` publican los permisos de Google
denegados al abrir la página. CookieYes conserva la elección del visitante.
El script que ya sincroniza las categorías de CookieYes comunica esa elección
a Google. La cita conserva el contenedor existente de Google Tag Manager.
Las páginas normales de WordPress aplican la misma elección cuando llega la
configuración firmada de la sede 66. En esas páginas se conserva la dirección
que recibe la etiqueta de Google y se usan sus etiquetas existentes.

Esta integración se instala en `wp-content/mu-plugins` de BS Capilar.

1. Guarda una copia privada de `bs-appointment.php` y de `consentimiento.php`
   y `privacy.js` en la carpeta `bs-diciembre-campanas`.
2. Prepara los archivos con `enable-cookieyes-default.patch`. Copia
   `cookieyes-default.php` en `bs-diciembre-campanas`. Comprueba los PHP
   con PHP 8.2 y el JavaScript con el analizador de Node.
3. Publica el archivo del estado inicial y `privacy.js`. Publica después los
   dos PHP que generan el HTML y `bs-capilar-cookieyes.php` en la raíz de
   `mu-plugins`. Una página que aún sirva la copia anterior puede usar el
   estado inicial de `privacy.js`.
4. Comprueba la página de campaña y la cita. En CRM selecciona el aviso
   CookieYes mediante la preparación de la clínica. Comprueba que WordPress
   recibe la configuración firmada y verifica de nuevo las URLs públicas.

Para revertirlo, retira primero `bs-capilar-cookieyes.php`. Restaura los dos
PHP que generan el HTML y después el JavaScript desde la copia de BS
Capilar. El archivo del estado inicial puede retirarse tras restaurar las
dos llamadas.
