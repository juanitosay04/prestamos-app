/**
 * Utilidades puras (compatibles con cliente y servidor) para calcular fechas de cronogramas
 * de cuotas sin desfases de zona horaria (usando fechas calendario UTC a mediodía).
 */

const YMD_REGEX = /^\d{4}-\d{2}-\d{2}$/

export function isValidYmd(value: unknown): value is string {
  return typeof value === "string" && YMD_REGEX.test(value.trim())
}

/**
 * Convierte cualquier Date o string ISO/"YYYY-MM-DD" a "YYYY-MM-DD" sin corrimientos de zona horaria.
 */
export function toYmd(input: Date | string): string {
  if (typeof input === "string") {
    const trimmed = input.trim()
    if (YMD_REGEX.test(trimmed)) return trimmed
    const isoPrefix = trimmed.slice(0, 10)
    if (YMD_REGEX.test(isoPrefix) && trimmed.includes("T00:00:00")) {
      return isoPrefix
    }
  }
  const d = new Date(input)
  if (isNaN(d.getTime())) {
    return new Intl.DateTimeFormat("en-CA", {
      timeZone: "America/Bogota",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).format(new Date())
  }
  const y = d.getUTCFullYear()
  const m = String(d.getUTCMonth() + 1).padStart(2, "0")
  const day = String(d.getUTCDate()).padStart(2, "0")
  return `${y}-${m}-${day}`
}

/**
 * Parsea "YYYY-MM-DD" a Date en mediodía UTC (12:00:00Z) para que nunca cambie de día
 * al mostrarse en America/Bogota (UTC-5) ni en servidores UTC (Vercel).
 */
export function parseYmdToUtcNoon(ymd: string): Date {
  const clean = toYmd(ymd)
  const [y, m, d] = clean.split("-").map(Number)
  return new Date(Date.UTC(y, (m || 1) - 1, d || 1, 12, 0, 0, 0))
}

function daysInUtcMonth(year: number, monthIndex0: number): number {
  return new Date(Date.UTC(year, monthIndex0 + 1, 0)).getUTCDate()
}

export function addDaysYmd(ymd: string, days: number): string {
  const d = parseYmdToUtcNoon(ymd)
  d.setUTCDate(d.getUTCDate() + days)
  return toYmd(d)
}

export function addMonthsAnchoredYmd(anchorYmd: string, monthsToAdd: number): string {
  const [y, m, day] = toYmd(anchorYmd).split("-").map(Number)
  const totalMonths = (m - 1) + monthsToAdd
  const targetYear = y + Math.floor(totalMonths / 12)
  const targetMonth = ((totalMonths % 12) + 12) % 12
  const maxDay = daysInUtcMonth(targetYear, targetMonth)
  const clampedDay = Math.min(day, maxDay)
  return `${targetYear}-${String(targetMonth + 1).padStart(2, "0")}-${String(clampedDay).padStart(2, "0")}`
}

/**
 * Calcula la siguiente fecha quincenal estrictamente posterior a `fromYmd`
 * usando dos días del mes (por ejemplo: 15 y 30, 5 y 20, 1 y 16).
 * Si alguno de los días es 29, 30 o 31 y el mes tiene menos días (ej. febrero),
 * cae automáticamente en el último día de ese mes.
 */
export function getNextBiweeklyYmd(fromYmd: string, day1: number, day2: number): string {
  const d1 = Math.max(1, Math.min(31, Math.round(day1) || 15))
  const d2 = Math.max(1, Math.min(31, Math.round(day2) || 30))

  const temp = parseYmdToUtcNoon(fromYmd)

  for (let k = 1; k <= 45; k++) {
    temp.setUTCDate(temp.getUTCDate() + 1)
    const year = temp.getUTCFullYear()
    const month = temp.getUTCMonth()
    const currentDay = temp.getUTCDate()
    const lastDayOfMonth = daysInUtcMonth(year, month)

    const target1 = Math.min(d1, lastDayOfMonth)
    const target2 = Math.min(d2, lastDayOfMonth)

    if (currentDay === target1 || currentDay === target2) {
      return toYmd(temp)
    }
  }

  return addDaysYmd(fromYmd, 15)
}

export function suggestFirstPaymentYmd(params: {
  disbursementDate: string
  interestType: string
  biweeklyDay1?: number | string | null
  biweeklyDay2?: number | string | null
}): string {
  const baseYmd = toYmd(params.disbursementDate)
  const type = params.interestType

  if (type === "MONTHLY") {
    return addMonthsAnchoredYmd(baseYmd, 1)
  }
  if (type === "WEEKLY") {
    return addDaysYmd(baseYmd, 7)
  }
  if (type === "DAILY") {
    return addDaysYmd(baseYmd, 1)
  }
  if (type === "BIWEEKLY") {
    const d1 = params.biweeklyDay1 ? parseInt(String(params.biweeklyDay1), 10) : 15
    const d2 = params.biweeklyDay2 ? parseInt(String(params.biweeklyDay2), 10) : 30
    if (d1 && d2) {
      return getNextBiweeklyYmd(baseYmd, d1, d2)
    }
    return addDaysYmd(baseYmd, 15)
  }

  return addMonthsAnchoredYmd(baseYmd, 1)
}

/**
 * Genera el arreglo completo de fechas ("YYYY-MM-DD") para las N cuotas de un préstamo.
 * - Siempre respeta `customDueDates` si el usuario las editó cuota por cuota.
 * - Siempre respeta `firstPaymentDate` como la fecha exacta de la Cuota #1 (incluyendo en Quincenal).
 */
export function generateScheduleYmds(params: {
  disbursementDate: string | Date
  firstPaymentDate?: string | Date | null
  interestType: string
  numberOfInstallments: number
  biweeklyDay1?: number | string | null
  biweeklyDay2?: number | string | null
  customDueDates?: string[] | null
}): string[] {
  const count = Math.max(1, Math.floor(params.numberOfInstallments || 1))

  if (
    Array.isArray(params.customDueDates) &&
    params.customDueDates.length === count &&
    params.customDueDates.every((d) => isValidYmd(d))
  ) {
    return params.customDueDates.map((d) => d.trim())
  }

  const disbursementYmd = toYmd(params.disbursementDate)
  const firstYmd = params.firstPaymentDate
    ? toYmd(params.firstPaymentDate)
    : suggestFirstPaymentYmd({
        disbursementDate: disbursementYmd,
        interestType: params.interestType,
        biweeklyDay1: params.biweeklyDay1,
        biweeklyDay2: params.biweeklyDay2,
      })

  const dates: string[] = [firstYmd]

  if (count === 1) return dates

  if (params.interestType === "MONTHLY") {
    for (let i = 1; i < count; i++) {
      dates.push(addMonthsAnchoredYmd(firstYmd, i))
    }
  } else if (params.interestType === "BIWEEKLY") {
    const d1 = params.biweeklyDay1 ? parseInt(String(params.biweeklyDay1), 10) : 0
    const d2 = params.biweeklyDay2 ? parseInt(String(params.biweeklyDay2), 10) : 0
    let prev = firstYmd
    for (let i = 1; i < count; i++) {
      const next = d1 > 0 && d2 > 0 ? getNextBiweeklyYmd(prev, d1, d2) : addDaysYmd(prev, 15)
      dates.push(next)
      prev = next
    }
  } else if (params.interestType === "WEEKLY") {
    let prev = firstYmd
    for (let i = 1; i < count; i++) {
      const next = addDaysYmd(prev, 7)
      dates.push(next)
      prev = next
    }
  } else if (params.interestType === "DAILY") {
    let prev = firstYmd
    for (let i = 1; i < count; i++) {
      const next = addDaysYmd(prev, 1)
      dates.push(next)
      prev = next
    }
  } else {
    for (let i = 1; i < count; i++) {
      dates.push(addMonthsAnchoredYmd(firstYmd, i))
    }
  }

  return dates
}
