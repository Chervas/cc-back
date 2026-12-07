# Prueba firmada de «Pedir cita»

La integración se instala en el directorio `wp-content/mu-plugins/bs-appointment`
de BS Medical y BS Capilar. El formulario sigue usando el puente y la
configuración de medición vigentes de la clínica.

1. Guarda una copia de `form.php` y `page.php` fuera del directorio público.
   Comprueba que `enable-form-probe.patch` se aplica a la versión instalada.
2. Prepara los dos archivos parcheados y `form-probe.php`. Valida los tres con
   PHP 8.2. Publica primero `form-probe.php`, después `form.php` y al final
   `page.php`, que añade la marca al formulario.
3. Comprueba en la URL publicada que se ve el formulario y que el verificador
   de Campañas obtiene la respuesta firmada. Una petición con firma inválida
   debe recibir un 403.

La petición usa `OPTIONS` con un desafío firmado que caduca en dos minutos.
La respuesta comparte con `POST` la validación, la serialización y la firma
del formulario. Los datos se generan en el servidor y el tráfico termina en
WordPress. Las comprobaciones de consentimiento y la recepción real siguen
teniendo sus propios estados en Campañas.

Para revertir la instalación, restaura primero `page.php` y luego
`form.php` desde la copia de esa web. Quedará libre el archivo
`form-probe.php` para retirarlo.
