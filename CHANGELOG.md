# Changelog

Historial de versiones de Nocturne. Las versiones `-beta` se publican en el canal beta de Android.

## 2.2.0 — 2026-12-28

**Chat con amigos y tu música privada** · web, android, windows, linux, ios

### Novedades

- Chat con tus amigos: escribe y manda canciones. Ves si las han leído, escuchado, añadido a una lista o reenviado
- Avisos cuando te escriben, también con la app cerrada, en Android y en la web. En Windows, con la app abierta o minimizada. Se activan en Ajustes › Cuenta
- Tu música privada: cada cuenta sube sus canciones, 3 GB si el servidor no pone otro límite, y solo las ve quien las sube. Puedes pedir que se compartan con todos
- Los vídeos con la letra se pueden crear en el servidor, sin que tu móvil o tu ordenador haga el trabajo
- Buzón: manda sugerencias y errores desde la app a quien lleva el servidor
- Ajustes separados en pestañas
- Más fluida: en Android pide la frecuencia más alta de tu pantalla, hasta 240 Hz, y las barras de progreso gastan mucho menos

### Correcciones

- Android: el ecualizador y el preamplificador ya se notan al momento, con el altavoz y por Bluetooth
- Las animaciones del visualizador van igual de rápido en todas las pantallas, y con «reducir movimiento» se quedan quietas

## 2.1.3 — 2026-12-28

**Vídeos de letra a 60 fps** · web, android, windows, linux, ios

### Novedades

- Los vídeos con la letra se crean a 60 fotogramas por segundo y con más calidad. Si el móvil no puede con 60, se hacen a 30
- Si una de las líneas elegidas suena lejos de las demás, la app dice cuál es y la quita con un toque

### Correcciones

- Al compartir la letra ya no se queda marcada, sin que se vea, la línea que estaba sonando: el vídeo dura lo que duran tus líneas
- Compartir canción: una sola barra de desplazamiento, botones del mismo ancho y el logo centrado en la imagen

## 2.1.2 — 2026-12-27

**Canciones que suenan bien desde el principio** · servidor

### Novedades

- Al añadir una canción de STREAM o de Spotify, el servidor escucha cómo suena. Si viene en mono o sin agudos, busca la versión de la discográfica de esa misma grabación y se queda con ella. Si no la hay, la canción se queda como vino
- `NOCTURNE_BETTER_AUDIO=false` lo desactiva

## 2.1.1 — 2026-12-27

**El reproductor en pantallas verticales** · web, android, windows, linux, ios

### Novedades

- Reproductor en pantallas verticales: la portada se ve entera arriba, con la letra o la cola y los controles debajo, a todo el ancho

### Correcciones

- La letra empieza a la altura correcta en todos los tamaños de pantalla, sin tanto hueco al principio

## 2.1.0 — 2026-12-27

**Tu biblioteca, playlists públicas y escuchar juntos** · web, android, windows, linux, ios

### Novedades

- Cada cuenta tiene su biblioteca: lo que añades solo sale en la tuya, y tú decides qué canciones compartes con todos. Las que ya estaban siguen siendo de todos
- «Añadidas por mí», en Ajustes › Cuenta: todo lo que has traído, con un interruptor en cada canción para compartirla. También puedes compartir siempre lo que añadas
- Playlists públicas: ábrelas a todas las cuentas del servidor, y encuentra y guarda las de los demás
- Playlists entre varios: deja que tus amigos añadan canciones a una lista. Cada canción dice quién la puso
- «Quién puede verla»: solo tú, tu perfil, todo el servidor o quien tenga el enlace, en un mismo sitio
- Escuchar juntos: crea un grupo y todos oís lo mismo a la vez. Los invitados pueden proponer canciones
- Los enlaces de amigo, de listas y de grupo pueden abrir la app instalada, en el móvil y en el ordenador
- Administración › Registro: quién ha añadido cada canción, de dónde y cuándo
- La búsqueda de canciones fuera de tu biblioteca se llama ahora STREAM
- Mismas formas en todos los temas: ventanas, menús, campos y botones redondeados también en Adaptativo, Oscuro, OLED y los demás
- Dispositivos, Cola y «Tus listas» rediseñados, igual que la barra de la letra, la pantalla de entrada y varias de administración

### Correcciones

- Vídeo: ya no se ve mal encajado en el reproductor a pantalla completa
- Letra: el ajuste de tiempo y los botones quedan en la misma fila en el móvil y en el panel lateral
- La pantalla de entrada usa el color de tu tema
- Copias de seguridad: en el móvil ya no se amontonan el texto y los botones

## 2.0.0 — 2026-12-27

**Nuevo diseño, amigos y app de Windows renovada** · web, android, windows, linux, ios

### Novedades

- Nuevo diseño en Inicio, Biblioteca y el reproductor, con un tema propio, Nocturne. Si usabas Midnight Glass verás el nuevo; puedes volver al anterior en Ajustes
- Amigos: añádelos por su usuario o con tu enlace, mira qué escuchan, mandaos canciones y escuchad una mezcla para los dos
- Perfil: tu frase, las listas que quieras publicar y lo que más pones. Puedes guardar en tu biblioteca las listas de tus amigos
- Tú decides qué ven: todo empieza apagado, hay sesión privada y puedes bloquear
- Windows: app nueva, mucho más pequeña. Actualiza sobre la anterior y conserva tu sesión y tus descargas
- Tema nuevo Glass27, con efecto de cristal
- Gestos: desliza una canción a la derecha para ponerla en la cola; en la portada del reproductor, a los lados para cambiar de canción y hacia abajo para cerrar
- Atajos nuevos: 0 a 9 para saltar dentro de la canción, G me gusta, A añadir a una lista, D dispositivos, Alt + ← / → para volver o avanzar de página, Ctrl + , para Ajustes y ? para verlos todos
- iPhone y iPad (iOS 26 o posterior): barra de abajo y mini reproductor del sistema, con Liquid Glass
- Listas de canciones: ritmo y energía de cada una en pantallas anchas, y ordenar la biblioteca por energía
- Tocar la canción que ya está sonando la empieza desde el principio. Para pausar, usa el reproductor
- La app de iPhone y iPad ya no tiene mismo volumen, mezcla automática ni fundido entre canciones: era necesario para que la música siga con la pantalla bloqueada
- Al borrar una cuenta se borran también su historial, sus me gusta y sus accesos. Sus listas se conservan, sin enlace público

### Correcciones

- iPhone y iPad: la música sigue con la pantalla bloqueada, con botones de anterior y siguiente. Con el ecualizador activado todavía puede callarse
- iPhone y iPad: la canción empieza con un solo toque, la pantalla ya no se queda ampliada o movida después de escribir, y el teclado no tapa las ventanas
- Android: con la música sonando y la app cerrada, tus otros dispositivos siguen viendo qué suena y controlándolo, y lo que añaden a la cola ya no se pierde
- Ordenador: la barra espaciadora siempre pausa o continúa la canción, en vez de pulsar el último botón
- Las portadas de la cola ya no desaparecen al cabo de unos días
- Si no se puede reproducir un vídeo, se prueba con otra subida de la misma canción; si no la hay, se explica por qué
- La web carga cada parte cuando la necesitas
- Las apps conectadas por Subsonic enseñan el nombre visible de tus amigos, no su usuario
- Servidor: una instalación nueva ya no falla al arrancar por una dependencia sin declarar (httpx)

## 1.5.0 — 2026-12-26

**Comparte la letra en vídeo** · android, windows, linux, ios

### Novedades

- Compartir letra: además de la imagen, un vídeo vertical con la letra animada, la portada, los artistas y la música de esas líneas
- Compartir letra: solo el audio de las líneas elegidas, en MP3 y con su portada
- Logo nuevo: la luna holográfica, en los iconos de todas las apps, la web y las tarjetas que compartes
- App de escritorio: busca versiones nuevas cada pocas horas, y en Windows solo instala las que llevan la firma de Nocturne

## 1.4.0 — 2026-12-25

**STREAM en Amperfy** · android, windows, linux, ios

### Novedades

- Amperfy y otras apps compatibles: el buscador enseña también las canciones de STREAM, y al añadir una a una lista se guarda antes en la biblioteca

### Correcciones

- App de escritorio: si la salida de sonido se queda colgada, la música sigue sola en vez de quedarse cargando
- iPhone: corregido el número de versión que comprueba AltStore al instalar

## 1.3.1 — 2026-12-24

**Reloj y pantalla al día** · android, windows, linux, ios

### Correcciones

- Android: los botones de pausa y anterior de los relojes (Huawei y otros) ya controlan Nocturne
- Android: al volver a la app se ve siempre la canción que está sonando

## 1.3.0 — 2026-12-24

**Suena mejor** · android, windows, linux, ios

### Novedades

- Mismo volumen en todas las canciones: ya no hay que tocarlo al cambiar de una a otra. Se puede quitar en Ajustes. En el navegador del iPhone no está disponible
- Mezcla automática: cada canción entra sobre el final de la anterior, al mismo ritmo cuando se puede. Se activa en Ajustes
- Dos mezclas nuevas en Inicio: Con energía y Tranquilo
- Las canciones parecidas y las mezclas tienen en cuenta cómo suena cada canción

## 1.2.1 — 2026-12-24

**Música con el iPhone bloqueado** · android, windows, linux, ios

### Correcciones

- En Safari de iPhone y iPad la canción ya no debería quedarse muda al bloquear la pantalla. Con el ecualizador o el karaoke activados aún puede pasar
- Administración › Tareas vuelve a abrirse

## 1.2.0 — 2026-12-23

**Más rápida, listas inteligentes y biblioteca ordenada** · android, windows, linux, ios

### Novedades

- Listas inteligentes: eliges las reglas (género, artista, año, escuchas...) y se rellenan solas
- Redescubre: una mezcla con canciones que te gustaban y hace tiempo que no escuchas
- Biblioteca por álbumes completos y en su orden, con géneros, y la lista de todas tus canciones
- Otras apps de música: entra con Amperfy, Symfonium o Feishin usando una contraseña de aplicación (Ajustes › Otras apps)
- Administración › Limpieza: propone arreglar títulos, duplicados y portadas, y todo se puede deshacer
- La web se abre aunque el servidor no responda

### Correcciones

- Las listas largas, el inicio y la biblioteca cargan mucho más rápido
- Buscar entiende faltas, palabras en cualquier orden y nombres como C.R.O o 3 Am
- Sin conexión con el servidor ya no pide iniciar sesión para escuchar lo descargado
- En ventanas pequeñas la cola ya no deja las canciones sin nombre

## 1.1.8 — 2026-12-22

**Letra correcta y volumen sin tirones** · android, windows, linux, ios

### Correcciones

- Mover el volumen con la letra en pantalla ya no da tirones
- El verso que termina se atenúa en vez de desaparecer un instante
- La letra de tu servidor manda sobre la que encuentra la app, también la que corrige cada usuario
- Fuera las traducciones pegadas a cada verso en algunas letras

## 1.1.7 — 2026-12-22

**Registro, fotos de perfil y orden en las listas** · android, windows, linux, ios

### Novedades

- Crear cuenta desde la app: el administrador elige si está cerrado, con aprobación o abierto
- Cuentas limitadas hasta que el administrador las marca como de confianza
- Ordena cada lista por título, último añadido o álbum, sin cambiar su orden
- Foto de perfil, guardada en el servidor
- La web se puede añadir a la pantalla de inicio del iPhone, con icono y a pantalla completa

### Correcciones

- Las fotos de los artistas son las del artista correcto
- La carátula ya no se dispara de tamaño al reproducir ni se corta con el ritmo
- El mezclador cabe entero en ventanas bajas
- Botones de las listas aplastados o cortados en el móvil
- Icono de reproducir centrado

## 1.1.6 — 2026-12-22

**Vídeos, karaoke, mezclador y Clear Glass** · android, windows, linux, ios

### Novedades

- Vídeo: el videoclip oficial mientras suena la canción, sincronizado aunque tenga intro, también a pantalla completa
- STREAM (lo activa el administrador): busca, escucha al momento y guarda lo que te guste
- Karaoke y mezclador de voz, batería, bajo y otros, también en Android, con una separación de mucha más calidad y más rápida
- Tema Clear Glass, claro u oscuro, con el color de la portada
- Listas públicas o privadas: compártelas con un enlace
- Importar de Spotify pegando el enlace de una lista pública, sin conectar ninguna cuenta
- Animaciones que siguen el ritmo real de cada canción
- Tarjeta de letra nueva, con los colores de la portada
- Android: widget con la letra en tiempo real
- Android y Windows: la app se actualiza sola desde el aviso
- Guardar MP3 en el dispositivo

### Correcciones

- Las canciones empiezan antes, sobre todo con datos móviles
- El karaoke ya no se corta ni da tirones
- Títulos y artistas invertidos al guardar desde STREAM
- La web ya no se queda en blanco tras actualizar el servidor
- Textos partidos, solapados o descentrados en varias pantallas

## 1.1.6-beta.11 — 2026-12-22

**Videoclips, mezclador en Android y Spotify por enlace** · android, windows, linux, ios

### Novedades

- Videoclip oficial también en las canciones guardadas, sincronizado con la música aunque tenga intro
- Mezclador en Android: voz, batería, bajo y otros, cada uno con su volumen
- Importar de Spotify pegando el enlace de una lista pública, sin conectar ninguna cuenta
- Karaoke listo en menos de medio minuto en la mayoría de canciones
- Qué probar en esta beta: el videoclip de una canción guardada, el mezclador con la pantalla bloqueada y la tarjeta de letra en Instagram

### Correcciones

- Tarjeta de letra: los colores salen de lo que más ocupa en la portada y el fondo de la historia va a juego
- Los botones de vídeo y mezclador llevan texto y se ven en el móvil

## 1.1.6-beta.10 — 2026-12-22

**Vídeo, listas compartidas y ritmo** · android, windows, linux, ios

### Novedades

- Ver el vídeo de las canciones de STREAM mientras suenan, también a pantalla completa y con calidad automática
- Listas públicas o privadas: comparte un enlace de Nocturne y deja de funcionar si la vuelves privada
- Las animaciones siguen el ritmo real de cada canción, también en Android
- Qué probar en esta beta: el vídeo de una canción de STREAM, compartir una lista y las animaciones al ritmo
- Tarjeta de letra nueva, con los colores vivos de la portada

### Correcciones

- Clear Glass: sin rectángulos blancos ni fondos grises, con mejor cristal y bordes
- Textos partidos o tapados en Inicio, Ajustes y el reproductor a pantalla completa
- La barra de progreso del minirreproductor ya no se sale por la esquina

## 1.1.6-beta.9 — 2026-12-15

**Actualizar desde la app** · android, windows, linux, ios

### Novedades

- Android y Windows: al pulsar el aviso de nueva versión, la app descarga la actualización ella misma (con barra de progreso), comprueba su huella SHA-256 y solo te pide confirmar la instalación. En Android se abre el instalador del sistema; en Windows, «Instalar y reiniciar» instala en silencio y vuelve a abrir Nocturne.

## 1.1.6-beta.8 — 2026-12-15

**Widget de letra** · android, windows, linux, ios

### Novedades

- Android: nuevo widget «Nocturne letra» con la letra sincronizada en tiempo real (línea anterior, la actual resaltada y las dos siguientes). Por defecto usa el tema y el acento elegidos en la app; se puede cambiar al colocarlo.

### Correcciones

- Android: el cambio de línea de la letra en los widgets llega en su momento exacto, no hasta un segundo tarde.
- Android Auto: se retira la línea de la letra en el coche (no funcionaba); la opción desaparece de Ajustes.

## 1.1.6-beta.7 — 2026-12-14

**Karaoke que no se para** · android, windows, linux, ios

### Correcciones

- Android: el karaoke ya no se para al medio segundo en algunas canciones (el reproductor se pausaba al ceder el foco de audio a la pista instrumental).

## 1.1.6-beta.6 — 2026-12-14

**Guardar MP3 en el dispositivo** · android, windows, linux, ios

### Novedades

- «Guardar MP3 en el dispositivo» en el menú de cada canción: descarga la canción entera a la carpeta de Descargas del equipo, con título, artista, álbum y portada. Si el original ya es MP3 se entrega tal cual; si no, se convierte a 320 kbps.

## 1.1.6-beta.5 — 2026-12-14

**Karaoke sin cortes** · android, windows, linux, ios

### Correcciones

- El karaoke ya no petardea ni da tirones: la pista se sincroniza con correcciones suaves que no deforman el audio, y solo salta de posición cuando de verdad hace falta.

## 1.1.6-beta.4 — 2026-12-14

**Stems con Mel-Band RoFormer** · android, windows, linux, ios

### Novedades

- Stems de mucha más calidad: la voz y el instrumental (karaoke) se separan con Mel-Band RoFormer de Kimberley Jensen (MIT); batería, bajo y otros siguen con Demucs.
- Resultados de STREAM: al pasar el ratón o empezar a pulsar uno, el servidor lo prepara para que empiece antes.
- Créditos de los modelos de separación en Ajustes → Acerca de.

### Correcciones

- La web ya no se queda con una versión vieja en caché (pantalla en blanco tras actualizar el servidor).

## 1.1.6-beta.3 — 2026-12-14

**Actualizaciones de betas en el PC** · android, windows, linux, ios

### Correcciones

- La app de PC con una beta instalada ya encuentra las nuevas betas (antes solo miraba las versiones estables y decía «estás al día»).

## 1.1.6-beta.2 — 2026-12-14

**Canciones que empiezan antes** · android, windows, linux, ios

### Novedades

- Precarga por intención: al pasar el ratón por una canción (PC) o al empezar a pulsarla (móvil), ya se descarga su principio, así que suena casi al instante.
- STREAM: el servidor prepara en segundo plano los primeros resultados de cada búsqueda; al tocar uno empieza mucho antes.

### Correcciones

- Android empieza a reproducir con 1 s de audio en vez de 2,5 s: se nota sobre todo con datos móviles.

## 1.1.6-beta.1 — 2026-12-13

**Clear Glass y STREAM** · android, windows, linux, ios

### Novedades

- Nuevo tema Clear Glass (claro, oscuro o según el sistema): paneles de cristal casi transparentes, color de énfasis sacado de la carátula y brillo que late al ritmo. En Windows 11 se ve el escritorio a través de la ventana.
- STREAM (opcional, lo activa el admin): busca en «STREAM», escucha al momento y añádela a tu biblioteca si te gusta.
- Ajustes de transparencia, fondo (carátula o fondos incluidos), «Reducir transparencia» y «Brillo al ritmo».

### Correcciones

- Los controles de las letras ya no se solapan en el panel lateral.
- La barra de herramientas de las listas ya no es una franja opaca en Clear Glass.

## 1.1.5 — 2026-12-13

**Stems, traducción con IA y reimportación de Spotify** · android, windows, linux, ios

### Novedades

- Separar stems (voz, batería, bajo, resto e instrumental) con la GPU del servidor; descarga por pista o ZIP en FLAC/WAV/MP3, con BPM y tonalidad (Camelot).
- Mezclador de stems en el reproductor (PC, web e iPhone) y modo Karaoke (sin voz) en Android.
- Traducción de letras con IA local (17 idiomas) y opción «Traducir a…»; si la letra ya está en tu idioma, se traduce al inglés.

### Correcciones

- Al reimportar una playlist de Spotify, las canciones añadidas a mano se quedan en su sitio y lo de Spotify sigue su orden.
- «No se ha podido traducir la letra» con canciones en tu mismo idioma.
- La página de descargas muestra también las betas de Windows y Linux.

## 1.1.5-beta.1 — 2026-12-13

**Stems, traducción con IA y reimportación de Spotify** · android, windows, linux, ios

### Novedades

- Separar stems (voz, batería, bajo, resto e instrumental) con la GPU del servidor; descarga por pista o ZIP en FLAC/WAV/MP3, con BPM y tonalidad (Camelot).
- Mezclador de stems en el reproductor (PC, web e iPhone) y modo Karaoke (sin voz) en Android.
- Traducción de letras con IA local (17 idiomas) y opción «Traducir a…»; si la letra ya está en tu idioma, se traduce al inglés.

### Correcciones

- Al reimportar una playlist de Spotify, las canciones añadidas a mano se quedan en su sitio y lo de Spotify sigue su orden.
- «No se ha podido traducir la letra» con canciones en tu mismo idioma.

## 1.1.4 — 2026-12-13

**Letras: buscar, sincronizar, traducir y reportar** · android, windows, linux, ios

### Novedades

- Buscar letras en LRCLIB, Genius y LyricsMania y añadirlas a cualquier canción (Texto, Archivo o Buscar en línea), para todos los usuarios.
- Sincronizar letras tocando la pantalla, con ajuste fino línea a línea; opción de compartirlas con LRCLIB.
- Traducir la letra (traducción de la comunidad de Genius o traducción automática en tu servidor).
- Buscar canciones por una frase de la letra («En la letra»).
- Reportar «Letra incorrecta»: el admin recibe un aviso por correo y lo revisa en Admin → Letras, con historial para deshacer cambios.
- Si no hay letra en LRCLIB, el servidor la busca solo en otras fuentes y lo reintenta cada 6 horas.
- Los controles de sincronización de la letra se ocultan solos y aparecen al mover el ratón o tocar.

### Correcciones

- Admin → Letras cuenta todas las letras (antes solo las subidas a mano) y muestra cuáles faltan de verdad.
- Las horas de las tareas de Admin ya son correctas.

## 1.1.3 — 2026-12-12

**Correos de bienvenida y recuperar contraseña** · android, windows, linux, ios

### Novedades

- Correo de bienvenida al crear un usuario, con su usuario y contraseña temporal (casilla en Admin → Usuarios).
- Enviar por correo una nueva contraseña temporal al restablecerla desde Admin.
- «¿Has olvidado la contraseña?»: enlace por correo de un solo uso, válido 30 minutos (también en la web /forgot-password).
- Correo de cada usuario en Admin y en Ajustes → Cuenta.

### Correcciones

- La antigua interfaz de NOVA que quedaba guardada en el navegador en spotify.alexcloudweb.es se borra sola y redirige a Nocturne.

## 1.1.2 — 2026-12-12

**Modo sin conexión, compartir y contraseña propia** · android, windows, linux, ios

### Novedades

- Modo sin conexión: las últimas 30 canciones que escuchas se guardan solas (ajustable en Ajustes).
- Descargas al estilo Netflix de playlists, álbumes, mixes y canciones, con progreso, pausa y sincronización; pantalla «Descargas» en la Biblioteca y en Android Auto.
- Aviso de «Sin conexión», canciones disponibles marcadas con ⬇ y filtro «Disponibles sin conexión»; escuchas y Me gusta se envían al volver la conexión.
- Compartir canción: tarjeta con la portada, imagen y enlace universal para abrirla en Spotify, Apple Music y más.
- Historia de Instagram: comparte la tarjeta de letras, el resumen o una canción como pegatina en tus historias (Android e iPhone).
- Los usuarios que crea un admin eligen su propia contraseña al entrar por primera vez; «Cambiar contraseña» en Ajustes → Cuenta.

### Correcciones

- En Android la música vuelve a sonar con el modo sin conexión.
- Importar desde Spotify muestra el creador de cada playlist en vez de «[object Object]».

## 1.1.2-beta.5 — 2026-12-12

**Contraseña propia para usuarios nuevos (beta)** · android, windows, linux, ios

### Novedades

- Los usuarios que crea un admin eligen su propia contraseña en el primer inicio de sesión.
- Cambiar contraseña en Ajustes → Cuenta (cierra la sesión en los demás dispositivos).
- Admin → Usuarios: casilla para obligar a cambiar la contraseña y etiqueta «Contraseña temporal».

## 1.1.2-beta.4 — 2026-12-02

**Arreglo de reproducción en Android (beta)** · android, windows, linux, ios

### Correcciones

- En Android la música vuelve a sonar: el modo sin conexión bloqueaba la reproducción por un fallo al conectar con su módulo nativo.
- Importar desde Spotify ya muestra el creador de cada playlist en vez de «[object Object]».

## 1.1.2-beta.3 — 2026-11-29

**Compartir canciones (beta)** · android, windows, linux, ios

### Novedades

- Compartir canción desde el menú de la canción o el reproductor: tarjeta con la portada (historia o cuadrada), historia de Instagram, guardar o compartir la imagen y enlace universal para abrirla en Spotify, Apple Music y más.

## 1.1.2-beta.2 — 2026-11-28

**Modo sin conexión y descargas (beta)** · android, windows, linux, ios

### Novedades

- Las últimas 30 canciones que escuchas se guardan solas para oírlas sin conexión (ajustable por número o por espacio en Ajustes).
- Descargas al estilo Netflix de playlists, álbumes, mixes y canciones, con progreso, pausa y sincronización automática; pantalla «Descargas» en la Biblioteca.
- Modo sin conexión: aviso, canciones disponibles marcadas con ⬇ y filtro «Disponibles sin conexión»; las escuchas y los Me gusta se envían al volver la conexión.
- Android: descargas en segundo plano con la app cerrada y sección «Descargas» en Android Auto.

## 1.1.2-beta.1 — 2026-11-27

**Compartir en historias de Instagram (beta)** · android, windows, linux, ios

### Novedades

- Botón «Historia de Instagram» en la tarjeta de letras y en el resumen de Estadísticas: abre el editor de historias con la tarjeta como pegatina y el fondo con sus colores (Android e iPhone).

## 1.1.1 — 2026-11-19

**Android Auto, ecualizador y widgets** · android, windows, linux, ios

### Novedades

- Android Auto: Nocturne en la pantalla del coche con Hecho para ti, playlists, Me gusta, recientes, álbumes y artistas, búsqueda por voz y controles.
- Reproducción nativa en Android: más estable en segundo plano, sin silencios entre canciones y funciona con la app cerrada.
- Ecualizador de 10 bandas con 18 modos y modos personalizados que se sincronizan con tu cuenta (también en Android Auto y con la app cerrada).
- Widgets para Android (mini, reproductor y en reproducción con letra y cola) con colores adaptativos, Material You, temas de Nocturne o personalizados.
- Los botones de volumen del móvil controlan el volumen del PC mientras lo controlas desde Nocturne, y la notificación muestra lo que suena allí.
- La app recuerda la canción, la cola y el punto donde ibas al cerrarla (también tras reiniciar el móvil).
- Portadas más rápidas: se cargan primero las que estás viendo y el servidor guarda las miniaturas.
- Informes de fallos: si la app se cierra de golpe puedes enviar el informe; también «Enviar informe de diagnóstico» en Ajustes.
- Opcional: la línea actual de la letra en la pantalla del coche.

### Correcciones

- Las letras y la barra de progreso se mueven con suavidad en Android.
- La portada del reproductor ya no se queda vacía al cambiar de canción y el fondo no parpadea.
- «Siguiente» vuelve a aparecer en la notificación y la pantalla de bloqueo.
- El aviso de nueva versión se ve en todos los temas.
- El fondo animado ya no falla al reaccionar a la música.

## 1.1.1-beta.11 — 2026-11-19

**Volumen del PC con los botones del móvil (beta)** · android, windows, linux, ios

### Novedades

- Mientras controlas el PC desde el móvil, los botones de volumen del móvil suben y bajan el volumen del PC, y la notificación muestra y controla lo que suena en el PC.

### Correcciones

- El fondo animado ya no puede fallar al reaccionar a la música (radio negativo).

## 1.1.1-beta.10 — 2026-11-19

**Widgets estables e informes de fallos (beta)** · android, windows, linux, ios

### Novedades

- Informes de fallos: si la app se cierra de golpe, al volver a abrirla puedes enviar el informe.
- Ajustes: «Enviar informe de diagnóstico».
- Administración: pestaña Diagnóstico con los informes recibidos.

### Correcciones

- Añadir un widget ya no cierra la app (fallo en la pantalla de configuración); la configuración es opcional y el widget se coloca siempre.
- La barra de progreso de los widgets vuelve a ser una barra.

## 1.1.1-beta.9 — 2026-11-19

**Arreglo de widgets (beta)** · android, windows, linux, ios

### Correcciones

- Los widgets de Android ya se pueden añadir (antes salía «No se ha podido añadir el widget»); la vista previa de la configuración se muestra y los selectores se leen bien.

## 1.1.1-beta.8 — 2026-11-19

**Widgets para Android (beta)** · android, windows, linux, ios

### Novedades

- Widgets de pantalla de inicio para Android: mini (2×1), reproductor (4×2) y en reproducción (4×4) con la letra sincronizada y la cola. Colores adaptativos según la portada, Material You, los temas de Nocturne (como la app) o personalizados, con transparencia y esquinas ajustables.

## 1.1.1-beta.7 — 2026-11-18

**Arreglo de reproducción en Android (beta)** · android, windows, linux, ios

### Correcciones

- En Android ya no se saltan las canciones solas (fallo del ecualizador en la beta.6).

## 1.1.1-beta.6 — 2026-11-18

**Ecualizador (beta)** · android, windows, linux, ios

### Novedades

- Ecualizador de 10 bandas con 18 modos (Más graves, Voces, Reguetón, Coche, Noche…) y modos personalizados que se guardan en tu cuenta y se sincronizan entre dispositivos.
- En Android el ecualizador funciona también con la app cerrada y en Android Auto.

## 1.1.1-beta.5 — 2026-11-18

**Portadas más rápidas (beta)** · android, windows, linux, ios

### Correcciones

- Las portadas cargan primero las que estás viendo (también al saltar al final de una playlist larga) y el servidor guarda las miniaturas para servirlas al instante.

## 1.1.1-beta.4 — 2026-11-18

**Arreglo del parpadeo (beta)** · android, windows, linux, ios

### Correcciones

- La portada del reproductor ya no se queda vacía al cambiar de canción y el fondo no parpadea.
- Los controles de la notificación y la pantalla de bloqueo vuelven a tener «Siguiente» (se quita el corazón).

## 1.1.1-beta.3 — 2026-11-18

**Aviso de actualización visible en todos los temas (beta)** · android, windows, linux, ios

### Correcciones

- El aviso de nueva versión se ve en todos los temas (antes dejaba un hueco vacío arriba con el tema Adaptive).
- Las letras y la barra de progreso vuelven a moverse con suavidad en Android.
- Las letras ya no pasan por debajo de los botones de ajuste.

## 1.1.1-beta.2 — 2026-11-18

**Recordar lo que sonaba (beta)** · android, windows, linux, ios

### Correcciones

- Al cerrar la app la música sigue sonando, y al volver a abrirla recupera la canción, la cola y el punto donde ibas (también tras reiniciar el móvil).

## 1.1.1-beta.1 — 2026-11-18

**Android Auto (beta)** · android, windows, linux, ios

### Novedades

- Android Auto: Nocturne en la pantalla del coche con Hecho para ti, playlists, Me gusta, recientes, álbumes y artistas, búsqueda por voz y botones de Me gusta, aleatorio y repetir.
- Reproducción nativa en Android: más estable en segundo plano y sin silencios entre canciones; funciona aunque la app esté cerrada.
- Opcional: la línea actual de la letra en la pantalla del coche (Ajustes).

### Correcciones

- En Android el fundido entre canciones (crossfade) se desactiva con la reproducción nativa.

## 1.1.0 — 2026-11-18

**Midnight Glass, iPhone, Nocturne en español y mucho más** · android, windows, linux, ios

### Novedades

- Nuevo diseño Midnight Glass: azul noche y paneles de cristal, con el color de la portada tiñendo el cristal. Es el tema por defecto; los demás siguen disponibles.
- Nuevo icono de la app.
- Versión para iPhone y iPad (.ipa para AltStore, SideStore o Sideloadly) con reproducción en segundo plano y controles en la pantalla de bloqueo; fuente de AltStore en nocturne.alexcloudweb.es/altstore.json.
- La app, en español e inglés (Ajustes → Idioma; por defecto, el del sistema).
- Mixes «Hecho para ti»: mixes diarios, «Redescubre» y «Lo más escuchado este mes», con opción de guardarlos como playlist.
- Reproducción automática de canciones parecidas cuando se acaba la cola.
- Temporizador para dormir con bajada suave del volumen.
- ListenBrainz: registra tus escuchas en tu perfil (Ajustes → Integraciones).
- Buscador dentro de playlists, Me gusta, mixes y álbumes.
- Selección múltiple y acciones masivas: añade a otra playlist (nueva o existente), a la cola o a Me gusta, o quita canciones de golpe.
- Tirador de desplazamiento rápido en listas largas.
- Compartir y guardar como imagen el resumen de Estadísticas y la tarjeta de letras en Android, iPhone, escritorio y web.

### Correcciones

- Las escuchas se guardan aunque cierres la app de golpe (sin duplicados).
- Las descargas ya no se quedan «en cola» para siempre tras reiniciar el servidor.
- Subidas grandes sin cargar el archivo entero en memoria.
- El aviso de nueva versión ya no queda cortado bajo la barra de estado.
- Estadísticas en el móvil: sin desplazamiento lateral, fecha completa y pestañas en una línea.
- Icono de Android completo en todos los lanzadores.

## 1.1.0-beta.9 — 2026-11-18

**Ajustes en Estadísticas (beta)** · android, windows, linux, ios

### Correcciones

- Estadísticas en el móvil: ya no se desplaza de lado ni aparece un cuadro blanco junto al reproductor.
- La fecha del periodo se ve completa y las pestañas caben en una línea.

## 1.1.0-beta.8 — 2026-11-18

**Buscar en playlists, acciones masivas y desplazamiento rápido (beta)** · android, windows, linux, ios

### Novedades

- Tirador de desplazamiento rápido en playlists y listas largas: arrástralo para saltar por la lista, con la letra o la posición mientras arrastras.
- Buscador dentro de las playlists, Me gusta, mixes y álbumes (sin tildes ni mayúsculas).
- Selección múltiple y acciones masivas: añade canciones (o la playlist entera) a otra playlist nueva o existente, a la cola o a Me gusta, y quítalas de golpe.

## 1.1.0-beta.7 — 2026-11-18

**Ajustes de la beta (beta)** · android, windows, linux, ios

### Correcciones

- El aviso de nueva versión ya no queda cortado bajo la barra de estado.
- Las secciones del inicio salen traducidas (Añadido recientemente).
- Las portadas de los mixes ya no repiten la misma imagen.

## 1.1.0-beta.6 — 2026-11-18

**Icono de Android corregido (beta)** · android, windows, linux, ios

### Correcciones

- El icono de la app en Android se veía recortado y ampliado; ahora se ve completo en todos los lanzadores (incluido el modo de iconos temáticos).

## 1.1.0-beta.5 — 2026-11-18

**Mixes hechos para ti (beta)** · android, windows, linux, ios

### Novedades

- Mixes diarios «Hecho para ti» según lo que escuchas, más «Redescubre» y «Lo más escuchado este mes», con portada propia.
- Guarda cualquier mix como playlist.

## 1.1.0-beta.4 — 2026-11-18

**Temporizador, reproducción automática y ListenBrainz (beta)** · android, windows, linux, ios

### Novedades

- Temporizador para dormir: 5 a 60 minutos, personalizado o al acabar la canción, con bajada suave del volumen.
- Reproducción automática: cuando se acaba la cola, sigue con canciones parecidas de tu biblioteca (se puede desactivar en Ajustes).
- ListenBrainz: registra tus escuchas en tu perfil de ListenBrainz con tu token (Ajustes → Integraciones).

## 1.1.0-beta.3 — 2026-11-18

**Nocturne en español (beta)** · android, windows, linux, ios

### Novedades

- La app ya está en español e inglés: elige el idioma en Ajustes o en el inicio de sesión (por defecto, el del sistema).
- Fechas, números y duraciones con el formato de tu idioma.
- Notificaciones de Android y de escritorio traducidas.

### Correcciones

- Las pestañas de Admin ya no se cortan en pantallas medianas.

## 1.1.0-beta.2 — 2026-11-18

**Más fiable: escuchas, descargas y subidas (beta)** · android, windows, linux, ios

### Novedades

- Las escuchas se guardan aunque cierres la app de golpe y se envían al volver (sin duplicados).

### Correcciones

- Las descargas que quedaban 'en cola' para siempre tras un reinicio del servidor ahora se marcan como fallidas y se vigilan.
- Las subidas grandes ya no cargan el archivo entero en memoria.
- Búsqueda de letras más respetuosa con LRCLIB cuando limita peticiones.
- Botón de cerrar del panel de dispositivos en el móvil.

## 1.1.0-beta.1 — 2026-11-18

**Midnight Glass, iOS y nuevo icono (beta)** · android, windows, linux, ios

### Novedades

- Nuevo diseño Midnight Glass: azul noche, paneles de cristal y el color de la portada tiñendo el cristal; es el tema por defecto (los demás temas siguen disponibles).
- Versión para iPhone/iPad (.ipa para instalar con AltStore, SideStore o Sideloadly) con reproducción en segundo plano y controles en la pantalla de bloqueo.
- Nuevo icono de la app.
- Fuente de AltStore en nocturne.alexcloudweb.es/altstore.json para recibir actualizaciones en iOS.

### Correcciones

- El botón de cerrar del panel de dispositivos en el móvil vuelve a estar arriba a la derecha.

## 1.0.9 — 2026-11-18

**Estadísticas y recaps** · web, android, windows, linux

### Novedades

- Nueva página Stats: minutos escuchados por semana, mes, año o desde siempre, con comparación con el periodo anterior e historial en gráfica.
- Top canciones, artistas y álbumes con veces escuchadas y minutos.
- Recap para compartir (semana, mes o año) con tus minutos, el top 5 de artistas con foto y tu canción más escuchada.
- Fotos de artistas (Deezer) en las páginas de artista.

### Correcciones

- Las escuchas se registran con los segundos reales escuchados (antes contaban siempre unos 30 s).

## 1.0.8 — 2026-11-18

**Ajuste de letras y edición de letras en Admin** · web, android, windows, linux

### Novedades

- Botones −0,5 s / +0,5 s en la vista de letras para ajustar la sincronización de cada canción; el ajuste se guarda en el servidor.
- Editar letras desde Admin: pega el texto o sube un .lrc, con vista previa; tiene prioridad sobre las letras automáticas.
- Revisor de letras: cuando un .lrc está incompleto o mal sincronizado se usa la letra de LRCLIB (sin tocar tus archivos).

### Correcciones

- El panel de dispositivos en el PC ya se abre hacia arriba y no atraviesa la barra de tareas.

## 1.0.7 — 2026-11-17

**Nocturne Connect, cola estilo Spotify y temas adaptativos** · web, android, windows, linux

### Novedades

- Control remoto con Nocturne Connect: elige desde el móvil canciones, álbumes o playlists para que suenen en otro dispositivo, y cambia su volumen, con la barra "Escuchando en…" y el panel de dispositivos.
- Cola estilo Spotify: lo que añades a la cola suena en tu orden aunque tengas el aleatorio, y después sigue con la playlist.
- Botón rápido "Añadir a la cola" en cada canción, con Deshacer.
- Tema Adaptive configurable con estilos: Classic, Subtle, Immersive, Vinyl, Concert y Reading.
- Ya se pueden repetir canciones en una playlist ("Añadir de nuevo").
- Títulos y artistas limpios de Spotify para las canciones importadas.
- Portadas oficiales para las canciones importadas.

### Correcciones

- Letras desincronizadas: se ignoran los .lrc generados con tiempos inventados y se vuelve a buscar la letra sincronizada de verdad.
- Canciones importadas sin letra.
- Registro de descargas duplicado.

## 1.0.6 — 2026-11-17

**Playlists, importar de Spotify y letras automáticas** · web, android, windows, linux

### Novedades

- Crea tus propias playlists: añade canciones desde cualquier lista, el reproductor o un álbum entero; renombra, reordena y quita canciones.
- Importa tus playlists de Spotify: conecta tu cuenta, elige la playlist y Nocturne reconoce las canciones que ya tienes y descarga las que faltan, en el mismo orden.
- Letras sincronizadas automáticas también para canciones con títulos de STREAM (unas 400 canciones de la biblioteca ganan letra).
- Aviso de nueva versión con notificación del sistema en Android (aunque la app esté cerrada) y en escritorio.
- Instalador de Windows y versiones para Linux (AppImage, .deb y .rpm) publicados en GitHub.

### Correcciones

- El servidor ya anuncia correctamente la integración con Spotify.
- Las listas de la app se actualizan solas al crear o editar playlists.

## 1.0.5 — 2026-11-17

**Firma de release para Android** · web, android

### Novedades

- La app de Android pasa a estar firmada con la clave oficial de Nocturne: la APK de esta web y la de GitHub son la misma y se actualizan entre sí.
- Las versiones de GitHub (releases) incluyen la APK firmada y la app de escritorio.

### Correcciones

- Esta actualización requiere desinstalar la app anterior UNA sola vez, porque cambia la firma. Tu biblioteca, likes y playlists están en el servidor y no se pierden; solo tendrás que volver a iniciar sesión y elegir tu tema.

## 1.0.4 — 2026-11-17

**Notificación multimedia, carátulas oficiales y arreglos** · web, android

### Novedades

- Notificación multimedia nueva en Android (Media3): portada, barra de progreso que avanza y permite saltar, Me gusta y Aleatorio, pantalla de bloqueo, Now Bar y auriculares Bluetooth.
- Carátulas oficiales automáticas: las canciones descargadas o subidas buscan su portada en iTunes y Deezer (hasta 1400 px).
- Las subidas conservan el nombre original del archivo y, si no traen etiquetas, el título y el artista se sacan de él.
- Canal Beta para probar versiones antes que nadie.

### Correcciones

- Las descargas se quedaban en cola para siempre y se rechazaban (error 403).
- Subir archivos desde el panel de administración fallaba siempre.
- El botón Admin desaparecía en Android al cabo de unas horas hasta volver a iniciar sesión.
- La cola del reproductor se salía de la pantalla con títulos largos en el móvil.
- Las descargas de STREAM se guardaban con la extensión duplicada (canción.opus.opus).
- El índice de búsqueda de la biblioteca estaba dañado e impedía editar algunas canciones.
- Los controles deslizantes eran invisibles en pantallas táctiles y algunas hojas inferiores quedaban pegadas a la barra de gestos.

## 1.0.4-beta.1 (beta) — 2026-11-16

**Notificación multimedia nueva (Media3)** · android

### Novedades

- Notificación multimedia moderna con AndroidX Media3: portada en alta resolución, título, artista y álbum.
- Barra de progreso que avanza en tiempo real y permite saltar a cualquier punto de la canción.
- Botones de Me gusta y Aleatorio en el panel de notificaciones (Repetir disponible en Bluetooth, Android Auto y relojes).
- Controles en la pantalla de bloqueo, la Now Bar de One UI y los botones de auriculares Bluetooth.
- Servicio en primer plano para que la música no se corte con la pantalla apagada.
- Canal Beta: las versiones de prueba se instalan aparte y avisan de nuevas betas y de la siguiente versión estable.

### Correcciones

- Las versiones beta ya no se confunden con las estables al buscar actualizaciones (comparación SemVer real).
- El código interno de versión de Android ahora deja hueco para betas, así que siempre se pueden instalar encima.

## 1.0.3 — 2026-11-16

**Temas y colores de acento** · web, android

### Novedades

- 11 temas de interfaz: Dark, Adaptive, OLED (negro puro), Dim, Midnight, Dracula, Nord, Tokyo Night, Catppuccin, Rosé Pine y Gruvbox.
- Tema Adaptive: el fondo es la portada que suena, difuminada, con un ambiente del color que predomina y fundido entre canciones.
- Selector de color de acento: Adaptive (color de la portada) u 8 colores fijos.

### Correcciones

- El color de la portada ya no pisa el acento que elijas manualmente.

## 1.0.2 — 2026-11-16

**Actualizaciones automáticas y pulido** · web, android

### Novedades

- Aviso de actualización dentro de la app con botón Actualizar ahora, y sección Updates en Ajustes.
- Animaciones nuevas: entrada y salida de la tarjeta de letras, cambio de pestaña en la biblioteca y selección de líneas. Respetan el ajuste Movimiento reducido.

### Correcciones

- Las pestañas de la biblioteca ya no se salen de la pantalla en móviles estrechos.
- La pestaña Canciones muestra un esqueleto de carga acorde a la lista.

## 1.0.1 — 2026-11-16

**Biblioteca, búsqueda y tarjetas de letras** · web, android

### Novedades

- Pestaña Canciones en la biblioteca con todas tus canciones y el total.
- Tarjeta de letras para Instagram: elige de 1 a 10 líneas y expórtalas como imagen 1080p (cuadrada o historia).
- Copia de seguridad del keystore de firma Android descargable desde el panel de administración.

### Correcciones

- La búsqueda volvía vacía en muchos casos (índice de texto completo roto): ahora encuentra artistas y canciones como Duki.
- La lista de artistas mezclaba colaboraciones («A, B») y le faltaban artistas: ahora cada artista aparece una sola vez.
- La página de un artista no mostraba las canciones en las que colabora.
- En Android, el buscador quedaba debajo de la cámara: la barra superior respeta ahora el notch.
- Las carátulas no cargaban en la notificación ni en la tarjeta de letras (faltaba CORS).

## 1.0.0 — 2026-11-08

**Primera versión de Nocturne** · web, android, windows

### Novedades

- Nueva interfaz web Nocturne sobre el servidor NOVA, con API /v1, sesiones seguras y panel de administración.
- Nocturne Connect: controla la reproducción de otro dispositivo (por ejemplo el PC desde el móvil).
- App para Android y app portable para Windows, con página de descargas.

### Correcciones

- Android: la app se cerraba al reproducir la primera canción (fallo en la notificación). Corregido en una reedición del 16 de noviembre.
