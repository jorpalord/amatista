// E4.3 (docs/_arch/evolucion/CONTRACT_E4_EFICIENCIA_MEDIBLE.md §3.1): tabla de precios VERSIONADA en el repo. Solo
// se aplica a conexiones por API key (una suscripcion nunca recibe precio) y solo a modelos listados aca: lo que no
// esta en la tabla queda con costo desconocido (nunca se adivina ni se usa el precio de un modelo "parecido").
//
// Cada entrada: el tipo de conexion y el id EXACTO del modelo (como se configura en la conexion; comparacion sin
// distinguir mayusculas), el precio en USD por millon de tokens, la fecha en que se comprobo y la fuente. Si una
// ejecucion uso cache (lectura o escritura) y la entrada no tiene ese precio, no se calcula (no se supone).
//
// Para agregar o actualizar un precio: una entrada con su fuente oficial y la fecha, y subir `version`. Un precio
// viejo no se edita en silencio: cambia la version, y cada costo calculado guarda la version con que se calculo.
import type { PriceTable } from './price-table'

export const PRICE_TABLE: PriceTable = {
  version: '2026-11-11.0',
  currency: 'USD',
  // Vacia a proposito: los precios reales los decide y confirma el usuario (modelos que usa con API key, fuente
  // oficial y fecha). Hasta entonces toda ejecucion queda con costo desconocido, como antes.
  entries: []
}
