import { prisma } from "@/lib/prisma"
import { sendTelegramDocument } from "@/lib/telegram"
import { getTelegramSettings } from "@/app/actions/settings"

export const TELEGRAM_ARCHIVE_PREFIX = "telegram:"

export function isTelegramArchivedUrl(url: string | null | undefined): boolean {
  return Boolean(url && url.startsWith(TELEGRAM_ARCHIVE_PREFIX))
}

export function extractTelegramFileId(url: string): string | null {
  if (!url.startsWith(TELEGRAM_ARCHIVE_PREFIX)) return null
  return url.slice(TELEGRAM_ARCHIVE_PREFIX.length).trim() || null
}

function inferMimeType(fileName: string): string {
  const lower = fileName.toLowerCase()
  if (lower.endsWith(".pdf")) return "application/pdf"
  if (lower.endsWith(".png")) return "image/png"
  if (lower.endsWith(".jpg") || lower.endsWith(".jpeg")) return "image/jpeg"
  if (lower.endsWith(".webp")) return "image/webp"
  return "application/pdf"
}

const formatMoney = (cents: number) =>
  `$${Math.round(cents / 100).toLocaleString("es-CO", { maximumFractionDigits: 0 })}`

/**
 * Envía el pagaré de un préstamo FINALIZADO (PAID) al grupo de Telegram con Rodolfo
 * y, una vez confirmado por Telegram, reemplaza el Base64 pesado en PostgreSQL
 * por una referencia mínima ("telegram:<file_id>"), liberando todo el espacio en BD.
 */
export async function archivePromissoryNoteToTelegram(
  loanId: string,
  reason: string = "Préstamo finalizado correctamente"
): Promise<{
  archived: boolean
  skipped?: boolean
  freedBytes?: number
  fileId?: string
  error?: string
}> {
  try {
    const loan = await prisma.loan.findUnique({
      where: { id: loanId },
      include: { client: true },
    })

    if (!loan) {
      return { archived: false, skipped: true, error: "Préstamo no encontrado" }
    }

    if (loan.status !== "PAID") {
      return { archived: false, skipped: true }
    }

    if (!loan.promissoryNoteUrl || isTelegramArchivedUrl(loan.promissoryNoteUrl)) {
      return { archived: false, skipped: true }
    }

    const originalDataUrl = loan.promissoryNoteUrl
    const freedBytes = Buffer.byteLength(originalDataUrl, "utf8")
    const fileName =
      loan.promissoryNoteName ||
      `pagare_${loan.client.firstName}_${loan.client.lastName}_${loan.id.slice(-6)}.pdf`.replace(/\s+/g, "_")

    let mimeType = inferMimeType(fileName)
    let base64Data = originalDataUrl

    const match = originalDataUrl.match(/^data:([^;]+);base64,(.+)$/)
    if (match) {
      mimeType = match[1] || mimeType
      base64Data = match[2]
    }

    const buffer = Buffer.from(base64Data, "base64")
    if (buffer.length === 0) {
      return { archived: false, skipped: true, error: "Archivo vacío" }
    }

    const freedMb = (freedBytes / (1024 * 1024)).toFixed(2)
    const nowCol = new Date().toLocaleString("es-CO", { timeZone: "America/Bogota" })

    const captionHtml =
      `🗄️ <b>PAGARÉ ARCHIVADO • PRÉSTAMO FINALIZADO</b>\n` +
      `────────────────────\n` +
      `👤 <b>Cliente:</b> ${loan.client.firstName} ${loan.client.lastName} (CC: <code>${loan.client.idDocument}</code>)\n` +
      `💰 <b>Capital Original:</b> <code>${formatMoney(loan.principalAmount)}</code>\n` +
      `✅ <b>Motivo:</b> ${reason}\n` +
      `📎 <b>Archivo:</b> <code>${fileName}</code>\n` +
      `💾 <b>Espacio liberado en la plataforma:</b> ${freedMb} MB\n` +
      `🆔 <b>Ref:</b> <code>#${loan.id.slice(-6).toUpperCase()}</code>\n` +
      `⏱️ <i>${nowCol}</i>\n` +
      `────────────────────\n` +
      `🤖 <i>Rodolfo • Archivo Histórico JyJ Préstamos</i>`

    const sendRes = await sendTelegramDocument({
      buffer,
      fileName,
      mimeType,
      captionHtml,
    })

    if (!sendRes.ok || !sendRes.fileId) {
      console.error("No se pudo archivar pagaré en Telegram (se mantiene en BD):", sendRes.error)
      return { archived: false, error: sendRes.error }
    }

    // Solo borramos el Base64 de Neon cuando Telegram ya confirmó el archivo
    await prisma.loan.update({
      where: { id: loanId },
      data: {
        promissoryNoteUrl: `${TELEGRAM_ARCHIVE_PREFIX}${sendRes.fileId}`,
      },
    })

    return {
      archived: true,
      freedBytes,
      fileId: sendRes.fileId,
    }
  } catch (error: any) {
    console.error("Error archiving promissory note to Telegram:", error)
    return { archived: false, error: error?.message || "Error al archivar pagaré" }
  }
}

/**
 * Descarga un pagaré archivado en Telegram usando su file_id para poder visualizarlo
 * o descargarlo desde la plataforma cuando se necesite.
 */
export async function downloadArchivedPromissoryNote(fileId: string): Promise<{
  buffer: Buffer
  filePath: string
} | null> {
  try {
    const settings = await getTelegramSettings()
    if (!settings.botToken) return null

    const metaRes = await fetch(
      `https://api.telegram.org/bot${settings.botToken}/getFile?file_id=${encodeURIComponent(fileId)}`,
      { cache: "no-store" }
    )
    const metaData = await metaRes.json()
    if (!metaRes.ok || !metaData?.ok || !metaData?.result?.file_path) {
      console.error("Telegram getFile error for archived promissory note:", metaData)
      return null
    }

    const filePath: string = metaData.result.file_path
    const fileRes = await fetch(
      `https://api.telegram.org/file/bot${settings.botToken}/${filePath}`,
      { cache: "no-store" }
    )
    if (!fileRes.ok) return null

    const arrayBuffer = await fileRes.arrayBuffer()
    return {
      buffer: Buffer.from(arrayBuffer),
      filePath,
    }
  } catch (error) {
    console.error("Error downloading archived promissory note from Telegram:", error)
    return null
  }
}
