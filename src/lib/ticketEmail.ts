import nodemailer from "nodemailer"
import { prisma } from "@/lib/prisma"

export const DEFAULT_SUPPORT_TICKET_EMAIL = "Juanestupinan901@gmail.com"

const categoryLabels: Record<string, string> = {
  BUG: "Error en la página",
  PAYMENT: "Problema con pago / cuota / mora",
  PDF: "Desglose o PDF",
  SUGGESTION: "Sugerencia o mejora",
  COMPLAINT: "Molestia / Queja",
  OTHER: "Otro",
}

const priorityLabels: Record<string, { label: string; color: string }> = {
  LOW: { label: "Baja", color: "#10b981" },
  MEDIUM: { label: "Media", color: "#f59e0b" },
  HIGH: { label: "Alta", color: "#f97316" },
  URGENT: { label: "URGENTE", color: "#ef4444" },
}

function escapeHtml(str: string): string {
  return str
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/\n/g, "<br/>")
}

export async function getTicketEmailDestination(): Promise<string> {
  try {
    const setting = await prisma.setting.findUnique({
      where: { key: "SUPPORT_TICKET_EMAIL" },
    })
    return setting?.value?.trim() || DEFAULT_SUPPORT_TICKET_EMAIL
  } catch {
    return DEFAULT_SUPPORT_TICKET_EMAIL
  }
}

/**
 * Envía el correo de notificación de un nuevo ticket directamente al correo del encargado
 * usando el mismo mecanismo SMTP_URL de nodemailer que el cron diario.
 */
export async function sendTicketNotificationEmail(data: {
  ticketId: string
  ticketCode: string
  title: string
  description: string
  category: string
  priority: string
  createdByName: string
  createdByEmail: string
  createdByRole: string
  loanRef?: string | null
  clientName?: string | null
  attachments?: Array<{ name: string; dataUrl: string }>
}): Promise<{ sent: boolean; loggedOnly?: boolean; error?: string }> {
  try {
    const toEmail = await getTicketEmailDestination()
    const prio = priorityLabels[data.priority] || { label: data.priority, color: "#3b82f6" }
    const cat = categoryLabels[data.category] || data.category
    const roleLabel = data.createdByRole === "ADMIN" ? "Admin / Socio" : "Secretaría"
    const nowCol = new Date().toLocaleString("es-CO", { timeZone: "America/Bogota" })
    const appBaseUrl = process.env.NEXT_PUBLIC_APP_URL || "https://prestamos-app-jy-j.vercel.app"
    const ticketUrl = `${appBaseUrl}/tickets?id=${data.ticketId}`

    const htmlContent = `
      <div style="font-family: Arial, Helvetica, sans-serif; max-width: 640px; margin: 0 auto; background: #0f172a; color: #e2e8f0; border-radius: 14px; overflow: hidden; border: 1px solid #1e293b;">
        <div style="background: linear-gradient(135deg, #1d4ed8, #4f46e5); padding: 20px 24px;">
          <p style="margin: 0; font-size: 11px; text-transform: uppercase; letter-spacing: 1.5px; color: #bfdbfe; font-weight: bold;">JyJ Préstamos • Mesa de Tickets</p>
          <h2 style="margin: 6px 0 0 0; font-size: 20px; color: #ffffff;">Nuevo Ticket ${data.ticketCode}: ${escapeHtml(data.title)}</h2>
        </div>

        <div style="padding: 24px;">
          <table style="width: 100%; border-collapse: collapse; margin-bottom: 18px; font-size: 13px;">
            <tr>
              <td style="padding: 8px 0; color: #94a3b8; width: 140px;"><strong>Reportado por:</strong></td>
              <td style="padding: 8px 0; color: #ffffff;">${escapeHtml(data.createdByName)} (${roleLabel}) • ${escapeHtml(data.createdByEmail)}</td>
            </tr>
            <tr>
              <td style="padding: 8px 0; color: #94a3b8;"><strong>Categoría:</strong></td>
              <td style="padding: 8px 0; color: #ffffff;">${escapeHtml(cat)}</td>
            </tr>
            <tr>
              <td style="padding: 8px 0; color: #94a3b8;"><strong>Prioridad:</strong></td>
              <td style="padding: 8px 0;">
                <span style="display: inline-block; padding: 3px 10px; border-radius: 999px; font-size: 11px; font-weight: bold; background: ${prio.color}22; color: ${prio.color}; border: 1px solid ${prio.color}55;">
                  ${prio.label}
                </span>
              </td>
            </tr>
            ${
              data.loanRef
                ? `<tr>
                    <td style="padding: 8px 0; color: #94a3b8;"><strong>Préstamo:</strong></td>
                    <td style="padding: 8px 0; color: #93c5fd; font-family: monospace;">#${escapeHtml(data.loanRef)}${data.clientName ? ` — ${escapeHtml(data.clientName)}` : ""}</td>
                  </tr>`
                : ""
            }
            <tr>
              <td style="padding: 8px 0; color: #94a3b8;"><strong>Fecha y Hora:</strong></td>
              <td style="padding: 8px 0; color: #cbd5e1;">${nowCol}</td>
            </tr>
          </table>

          <div style="background: #1e293b; border-radius: 10px; padding: 16px; border: 1px solid #334155; margin-bottom: 20px;">
            <p style="margin: 0 0 8px 0; font-size: 11px; text-transform: uppercase; letter-spacing: 1px; color: #94a3b8; font-weight: bold;">Descripción del percance / solicitud</p>
            <p style="margin: 0; font-size: 14px; line-height: 1.6; color: #f8fafc;">${escapeHtml(data.description)}</p>
          </div>

          ${
            data.attachments && data.attachments.length > 0
              ? `<p style="font-size: 12px; color: #93c5fd; margin-bottom: 18px;">📎 Este ticket incluye <strong>${data.attachments.length} captura(s) de pantalla</strong> adjunta(s) en este correo.</p>`
              : ""
          }

          <div style="text-align: center; margin-top: 24px;">
            <a href="${ticketUrl}" style="display: inline-block; background: #2563eb; color: #ffffff; text-decoration: none; font-weight: bold; font-size: 13px; padding: 12px 24px; border-radius: 10px;">
              Abrir Ticket en JyJ Préstamos
            </a>
          </div>
        </div>

        <div style="background: #020617; padding: 14px 24px; font-size: 11px; color: #64748b; text-align: center;">
          Sistema Automático de Soporte • JyJ Préstamos
        </div>
      </div>
    `

    // Leer SMTP_URL de variable de entorno o de Setting (igual que /api/cron/daily-email)
    let smtpUrl = process.env.SMTP_URL
    if (!smtpUrl) {
      const smtpSetting = await prisma.setting.findUnique({ where: { key: "SMTP_URL" } }).catch(() => null)
      smtpUrl = smtpSetting?.value?.trim() || undefined
    }

    if (!smtpUrl) {
      console.warn(`SMTP_URL no está configurado. Ticket ${data.ticketCode} para ${toEmail} registrado en consola.`)
      return { sent: false, loggedOnly: true }
    }

    const emailAttachments = (data.attachments || [])
      .slice(0, 5)
      .map((att, idx) => {
        const match = att.dataUrl.match(/^data:([^;]+);base64,(.+)$/)
        if (!match) return null
        return {
          filename: att.name || `captura_${idx + 1}.png`,
          content: Buffer.from(match[2], "base64"),
          contentType: match[1],
        }
      })
      .filter(Boolean) as Array<{ filename: string; content: Buffer; contentType: string }>

    const transporter = nodemailer.createTransport(smtpUrl)
    await transporter.sendMail({
      from: '"JyJ Préstamos - Tickets" <noreply@jyjprestamos.com>',
      to: toEmail,
      subject: `[${prio.label}] Ticket ${data.ticketCode}: ${data.title}`,
      html: htmlContent,
      attachments: emailAttachments,
    })

    return { sent: true }
  } catch (error: any) {
    console.error("Error sending ticket notification email:", error)
    return { sent: false, error: error?.message || "Error al enviar correo del ticket" }
  }
}
