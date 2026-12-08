# Caracterización con trazas

Un test de caracterización (golden master) fija lo que el código *hace* hoy,
para poder comprobar un refactor contra eso. Con FlowTrace lo que se fija es
una traza: grabas una antes del cambio, otra después, y comparas el
comportamiento.

`flowtrace diff` (CLI) y `trace_behavior_diff` (herramienta MCP) hacen la
comparación; es el mismo código. El antiguo `trace_diff` solo compara qué
métodos corrieron y su duración media: no ve argumentos, resultados ni errores.

## Flujo de trabajo

```bash
# 1. Graba la base en la revisión buena y versiónala.
flowtrace run -- python checkout.py          # escribe .flowtrace/<timestamp>.jsonl
mkdir -p characterisation
cp .flowtrace/<timestamp>.jsonl characterisation/checkout.jsonl

# 2. Tras el cambio, graba otra vez y compara.
flowtrace run -- python checkout.py
flowtrace diff characterisation/checkout.jsonl .flowtrace/<nuevo-timestamp>.jsonl
echo $?        # 0 igual, 1 distinto, 2 error de uso / E/S o comparación incompleta
```

Ejecuta el programa con una entrada fija y define un prefijo de paquete
(`flowtrace init` lo detecta) para que la traza contenga tu código y no los
frameworks.

Opciones: `--ignore-method <glob>` y `--ignore-key <clave>` (repetibles),
`--ignore-order`, `--no-error-msg`, `--no-normalize-addresses` (compara las
direcciones de memoria como `0x7f3a…` tal cual, en vez de `0x<addr>`), `--limit N` (ejemplos por categoría, 10 por
defecto; los conteos son siempre exactos), `--json` (el mismo objeto que
devuelve la herramienta MCP).

## Un solo comando: `flowtrace check`

```bash
flowtrace check -- python checkout.py            # primera vez: graba la baseline, sale con 0
flowtrace check -- python checkout.py            # después: compara con ella
flowtrace check --update -- python checkout.py   # reemplaza la baseline
```

Ejecuta el comando con `flowtrace run` y compara con el mismo código que
`flowtrace diff`, así que los flags de ignores (`--ignore-key`, `--ignore-method`,
`--ignore-order`, `--no-error-msg`, `--no-normalize-addresses`, `--ignore-file`,
`--max-spans`) y la normalización por defecto funcionan igual.

| Salida | Significado |
|---|---|
| 0 | el comportamiento no cambió, o no había baseline y esta ejecución lo es |
| 1 | el comportamiento cambió |
| 2 | no se pudo ejecutar o comparar: el comando salió con error, no se ejecutó ninguna función instrumentada, o la comparación quedó incompleta |

Un comando que falla es salida 2 y no toca la baseline: una ejecución cortada a
la mitad se leería como "llamadas que ya no ocurren". La salida es una línea si
no cambió nada; si cambió, las llamadas que difieren (como mucho `--limit`, por
defecto 5), luego `… y N más` y el comando `flowtrace diff` que las muestra todas.

**Dónde viven las baselines.** `.flowtrace/baselines/<clave>.jsonl` (más un
`<clave>.json` con el comando y las fechas, y `<clave>.current.jsonl`, la última
ejecución). Es el directorio que `flowtrace init` ignora en git y donde `flowtrace
run` ya escribe, así que grabar una no ensucia el árbol de trabajo; el primer
`check` tras un `git clone` vuelve a grabar en vez de comparar. La clave es un slug
del comando más un hash del comando y de su directorio relativo al proyecto, así que
varios checks conviven. Fíjala con `--name` si el comando va a cambiar (renombrar un
script empieza una baseline nueva, y esa graba el comportamiento refactorizado como
verdad). Una baseline que CI deba ver es una traza versionada comparada con
`flowtrace diff`, como arriba.

### Comandos que salen con error a propósito: `--allow-exit`

Un CLI que devuelve 1 para "encontré diferencias", o el test de una ruta de
error, sale con código distinto de 0 por diseño. Lista sus códigos y se traza y
se compara como cualquier otra ejecución:

```bash
flowtrace check --allow-exit 1 -- node lint-report.js      # un código
flowtrace check --allow-exit 1,3 -- node lint-report.js    # varios
```

`--allow-exit` recibe una lista de enteros de 0 a 255 separados por comas; todo
lo demás es un error de uso (salida 2) antes de ejecutar el comando. Un código
distinto de 0 que no esté en la lista sigue siendo salida 2 con el resumen, y el
mensaje nombra la opción a usar si el código era esperado.

El código de salida es parte de lo que se compara, en toda ejecución, con o sin
la opción: el `<clave>.json` de la baseline lo guarda como `exitCode`, y un código
distinto es una diferencia (salida 1) que se muestra como `! código de salida:
0 → 1` aunque todas las llamadas trazadas sean iguales. Sale antes que las
llamadas, así que `--limit` nunca lo recorta, y cuenta también con `--changed`,
porque el comando se ejecuta entero. Una baseline grabada antes de que existiera
el campo no tiene código que comparar: es "desconocido", no una diferencia;
`--update` lo guarda.

Una salida distinta de 0 que no es del programa (`flowtrace run` que no consigue
arrancar la capa de captura) no se distingue de la suya por el código, así que
listar 1 o 2 puede dejar pasar ese fallo hasta la comparación; una traza vacía
sigue siendo salida 2, y entonces se muestra el final de la salida del comando.

### Solo los archivos que cambiaste: `--changed`

```bash
flowtrace check --changed -- python checkout.py          # árbol de trabajo vs HEAD
flowtrace check --changed HEAD~1 -- python checkout.py   # contra otra referencia
flowtrace run --changed -- python checkout.py            # el mismo límite, sin comparar
```

Los archivos son los de `git diff <ref>` (con y sin `git add`, más los nuevos sin
versionar; nunca `.flowtrace/`). Se convierten en el filtro propio de la capa de
captura (`FLOWTRACE_PACKAGE_PREFIX`), así que se acota lo que cada filtro sabe
expresar:

| Runtime | Qué instrumenta `--changed` |
|---|---|
| Node / TypeScript | exactamente los archivos cambiados, sean cuantos sean: el filtro de la capa acepta una lista de rutas separadas por comas. Una ruta con coma no se puede escribir en esa lista (no hay escape: `\` es el separador de rutas en Windows), así que se rechaza con salida 2 en vez de partirla en dos; vale también para un directorio de proyecto con una coma en su nombre |
| Python | el módulo de cada archivo (según la cadena de `__init__.py`). Un `__init__.py` selecciona su paquete entero |
| Java, Go, Rust | salida 2 con el motivo en una línea; no se traza nada en vez de todo |

Sin nada que trazar (no hay cambios, o ninguno en un archivo de ese runtime) dice
por qué y sale con 0 sin ejecutar el comando.

En `check` la baseline se graba siempre sobre todo el proyecto (una baseline
tomada sobre los archivos que difieren hoy no se podría comparar con una ejecución
posterior que difiera en otros), y `--changed` solo acota la ejecución que se
compara. Después ambas trazas se reducen a los spans declarados en los archivos
cambiados, por el campo `file` de sus eventos `enter`, con las llamadas
re-emparentadas al llamador conservado más cercano. Así un filtro de directorio o
paquete no produce falsas diferencias, y la comparación dice solo lo que pasó *en
los archivos que tocaste*. Si el comando nunca los alcanza, `check` lo dice y sale
con 0; si empieza o deja de alcanzarlos, es una diferencia (salida 1). Una baseline
grabada antes de que existiera `file` no se puede reducir: salida 2, regrábala con
`--update`.

## Qué se compara

Cada traza se pliega en un árbol de llamadas. La identidad de una llamada es
`lang|módulo|clase|método`; su contenido son `args`, `result` normalizados y el
tipo de error (y su mensaje, salvo `--no-error-msg`). Las listas de hermanas se
alinean con LCS, así una llamada insertada no desplaza todas las siguientes. El
veredicto es `same` o `different`, con conteos exactos de:

- `calls_added`, `calls_removed`, `calls_reordered`
- `args_changed` y `result_changed` (mismos argumentos, otra respuesta)
- `error_changed` (aparece, desaparece o cambia de tipo), `error_msg_changed`
- `count_changed`: cantidad de llamadas por método

Cada ejemplo trae la ruta de llamadas desde la raíz y solo las claves que
difieren.

## Qué se ignora o normaliza por defecto

- Se ignoran: `ts`, `duration_ns`, `trace_id`, `span_id`, `parent_id`,
  `thread`, `file`, `line`, `visibility`, `depth` y los stacks de error.
- `<redacted>` es igual a `<redacted>`.
- Los hashes de identidad (`Foo@1a2b3c`) y las direcciones de memoria
  (`0x7f3a9c0e1d40`, `<Foo object at 0x...>` de Python) se reemplazan por un
  marcador. Constantes hex cortas como `0xff` se comparan tal cual.
- El orden de claves dentro de args/result no importa.

## Cómo añadir ignores

Lo volátil que la captura no redacta (ids generados, fechas) aparecerá como
diferencia. Nómbralo:

```bash
flowtrace diff base.jsonl ahora.jsonl --ignore-key created_at --ignore-key 'result.order.id' \
  --ignore-method 'app.Logger.*'
```

- Una clave sola (`created_at`, `*_at`) calza a cualquier profundidad. Una ruta
  anclada en `args.` o `result.` calza exactamente ahí; `*` es un segmento.
- Los globs de `--ignore-method` se aplican a `módulo.clase.método`; la llamada
  que calza se descarta junto con todo lo que llama.

Para dejarlos fijos, pon un `characterisation.json` **junto a la traza base**
(se versiona con ella y llega a CI) o en `.flowtrace/` (solo local, porque
`flowtrace init` ignora ese directorio en git):

```json
{ "ignoreKeys": ["created_at", "result.order.id"],
  "ignoreMethods": ["app.Logger.*"],
  "ignoreOrder": false, "compareErrorMsg": true }
```

Las banderas se suman a las listas del archivo. Una clave desconocida en el
archivo es un error (salida 2): un typo no debilita la comparación en silencio.

## Valores truncados

Un valor cortado por la captura es `<truncated:{prefijo}...>`. Dos así se
comparan solo por el prefijo conservado: prefijos iguales cuentan como iguales,
pero se informa (`truncated_values` y un aviso) porque lo que sigue nunca se
vio. Las diferencias dentro del prefijo se reportan con la marca `truncated`.
Sube `max-arg-length` (0 = sin truncar) si los valores grandes importan.

## Límites

- **Hilos y async.** El orden entre hilos o tareas es planificación, no
  comportamiento. Si las trazas abarcan varios hilos y hay llamadas
  añadidas/quitadas/reordenadas, la salida lo avisa. Usa `--ignore-order` en
  esos flujos: las hermanas se comparan como conjunto sin orden (un cambio real
  dentro de una lista permutada se sigue reportando). Por defecto el orden es
  estricto.
- **Entre procesos.** Cada archivo es la traza de un proceso. Une antes los
  archivos de una petición si quieres comparar a través de un salto; si no, cada
  proceso se compara solo, y un span cuyo padre no está en el archivo es raíz.
- **Capas distintas.** Una traza de Node y una de Python del mismo programa
  tienen formas distintas (funciones anidadas, por ejemplo). Compara lo
  equivalente.
- **Tamaño.** El trabajo está acotado: pasado `--max-spans` (2.000.000 por
  defecto) o el presupuesto de alineación, la salida dice `truncated` /
  `complete: false`. Una comparación incompleta nunca sale con 0: un "igual" no
  demostrado no debe pasar una puerta de CI. Los conteos por método siguen
  cubriendo todo.
- Una traza de caracterización solo fija los caminos que tu ejecución recorrió.
