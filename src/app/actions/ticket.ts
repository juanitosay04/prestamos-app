"use server"

import { prisma } from "@/lib/prisma"
import { revalidatePath } from "next/cache"
import { getSession, getCurrentUserSummary } from "@/lib/session"
import { notifyTicketCreated, notifyTicketUpdated } from "@/lib/telegram"
import { sendTicketNotificationEmail } from "@/lib/ticketEmail"

export interface TicketAttachment {
  name: string
  dataUrl: string
}

export interface SerializedTicket {
  id: string
  ticketNumber: number
  ticketCode: string
  title: string
  description: string
  category: string
  priority: string
  status: string
  loanId: string | null
  loanRef: string | null
  loanClientName: string | null
  createdById: string
  createdByName: string
  createdByEmail: string
  createdByRole: string
  attachments: TicketAttachment[]
  resolvedAt: string | null
  createdAt: string
  updatedAt: string
  comments: Array<{
    id: string
    authorId: string
    authorName: string
    authorRole: string
    message: string
    attachmentData: string | null
    attachmentName: string | null
    createdAt: string
  }>
}

function formatTicketCode(num: number): string {
  return `TK-${String(num).padStart(4, "0")}`
}

function parseAttachments(json: string | null): TicketAttachment[] {
  if (!json) return []
  try {
    const parsed = JSON.parse(json)
    if (Array.isArray(parsed)) {
      return parsed.filter((a) => a && typeof a.dataUrl === "string")
    }
    return []
  } catch {
    return []
  }
}

export async function getTickets(): Promise<SerializedTicket[]> {
  try {
    const session = await getSession()
    if (!session || session.role === "INVESTOR") return []

    const whereClause =
      session.role === "ADMIN"
        ? {
            OR: [
              { status: { not: "DRAFT" } },
              { createdById: session.userId, status: "DRAFT" },
            ],
          }
        : {
            createdById: session.userId,
          }

    const tickets = await prisma.supportTicket.findMany({
      where: whereClause,
      include: {
        createdBy: { select: { id: true, name: true, email: true, role: true } },
        loan: {
          select: {
            id: true,
            client: { select: { firstName: true, lastName: true } },
          },
        },
        comments: {
          include: {
            author: { select: { id: true, name: true, role: true } },
          },
          orderBy: { createdAt: "asc" },
        },
      },
      orderBy: [{ createdAt: "desc" }],
    })

    return tickets.map((t) => ({
      id: t.id,
      ticketNumber: t.ticketNumber,
      ticketCode: formatTicketCode(t.ticketNumber),
      title: t.title,
      description: t.description,
      category: t.category,
      priority: t.priority,
      status: t.status,
      loanId: t.loanId,
      loanRef: t.loan ? t.loan.id.slice(-6).toUpperCase() : null,
      loanClientName: t.loan
        ? `${t.loan.client.firstName} ${t.loan.client.lastName}`.trim()
        : null,
      createdById: t.createdById,
      createdByName: t.createdBy.name,
      createdByEmail: t.createdBy.email,
      createdByRole: t.createdBy.role,
      attachments: parseAttachments(t.attachmentsJson),
      resolvedAt: t.resolvedAt ? t.resolvedAt.toISOString() : null,
      createdAt: t.createdAt.toISOString(),
      updatedAt: t.updatedAt.toISOString(),
      comments: t.comments.map((c) => ({
        id: c.id,
        authorId: c.authorId,
        authorName: c.author.name,
        authorRole: c.author.role,
        message: c.message,
        attachmentData: c.attachmentData,
        attachmentName: c.attachmentName,
        createdAt: c.createdAt.toISOString(),
      })),
    }))
  } catch (error) {
    console.error("Error fetching support tickets:", error)
    return []
  }
}

export async function getOpenTicketsCount(): Promise<number> {
  try {
    const session = await getSession()
    if (!session || session.role !== "ADMIN") return 0

    return await prisma.supportTicket.count({
      where: { status: "OPEN" },
    })
  } catch {
    return 0
  }
}

export async function saveTicket(data: {
  ticketId?: string | null
  title: string
  description: string
  category: string
  priority: string
  loanId?: string | null
  attachments?: TicketAttachment[]
  asDraft: boolean
}) {
  try {
    const session = await getSession()
    if (!session || session.role === "INVESTOR") {
      return { error: "No autorizado para gestionar tickets." }
    }

    const cleanTitle = (data.title || "").trim()
    const cleanDesc = (data.description || "").trim()
    const cleanAttachments = (data.attachments || []).slice(0, 5)

    if (!data.asDraft) {
      if (!cleanTitle) {
        return { error: "Debes escribir un asunto para enviar el ticket." }
      }
      if (!cleanDesc) {
        return { error: "Debes describir el percance o molestia antes de enviarlo." }
      }
    } else if (!cleanTitle && !cleanDesc && cleanAttachments.length === 0) {
      return { error: "Agrega al menos un asunto, una nota o una captura para guardar el borrador." }
    }

    const finalTitle = cleanTitle || "Borrador sin asunto"
    const finalDesc = cleanDesc || ""
    const targetStatus = data.asDraft ? "DRAFT" : "OPEN"
    const attachmentsJson = cleanAttachments.length > 0 ? JSON.stringify(cleanAttachments) : null
    const cleanLoanId = data.loanId && data.loanId.trim() !== "" ? data.loanId.trim() : null

    let savedTicket: any
    let shouldNotify = false

    if (data.ticketId) {
      const existing = await prisma.supportTicket.findUnique({
        where: { id: data.ticketId },
      })
      if (!existing) {
        return { error: "El borrador o ticket no fue encontrado." }
      }
      if (existing.createdById !== session.userId && session.role !== "ADMIN") {
        return { error: "Solo puedes editar tus propios borradores." }
      }
      if (existing.status !== "DRAFT" && session.role !== "ADMIN") {
        return { error: "Este ticket ya fue enviado y no puede editarse como borrador." }
      }

      const wasDraft = existing.status === "DRAFT"
      savedTicket = await prisma.supportTicket.update({
        where: { id: existing.id },
        data: {
          title: finalTitle,
          description: finalDesc,
          category: data.category || "OTHER",
          priority: data.priority || "MEDIUM",
          status: wasDraft ? targetStatus : existing.status,
          loanId: cleanLoanId,
          attachmentsJson,
        },
        include: {
          createdBy: { select: { name: true, email: true, role: true } },
          loan: {
            select: {
              id: true,
              client: { select: { firstName: true, lastName: true } },
            },
          },
        },
      })

      // Notificar únicamente cuando pasa de borrador a enviado (OPEN)
      shouldNotify = wasDraft && !data.asDraft
    } else {
      savedTicket = await prisma.supportTicket.create({
        data: {
          title: finalTitle,
          description: finalDesc,
          category: data.category || "OTHER",
          priority: data.priority || "MEDIUM",
          status: targetStatus,
          loanId: cleanLoanId,
          createdById: session.userId,
          attachmentsJson,
        },
        include: {
          createdBy: { select: { name: true, email: true, role: true } },
          loan: {
            select: {
              id: true,
              client: { select: { firstName: true, lastName: true } },
            },
          },
        },
      })

      shouldNotify = !data.asDraft
    }

    const ticketCode = formatTicketCode(savedTicket.ticketNumber)

    if (shouldNotify) {
      const loanRef = savedTicket.loan ? savedTicket.loan.id.slice(-6).toUpperCase() : null
      const clientName = savedTicket.loan
        ? `${savedTicket.loan.client.firstName} ${savedTicket.loan.client.lastName}`.trim()
        : null

      // Disparar Telegram (Rodolfo) y Correo a Juanestupinan901@gmail.com en paralelo sin bloquear la UI
      await Promise.allSettled([
        notifyTicketCreated({
          ticketCode,
          title: savedTicket.title,
          description: savedTicket.description,
          category: savedTicket.category,
          priority: savedTicket.priority,
          createdByName: savedTicket.createdBy.name,
          createdByRole: savedTicket.createdBy.role,
          loanRef,
          clientName,
          attachmentsCount: cleanAttachments.length,
          firstAttachment: cleanAttachments[0] || null,
        }),
        sendTicketNotificationEmail({
          ticketId: savedTicket.id,
          ticketCode,
          title: savedTicket.title,
          description: savedTicket.description,
          category: savedTicket.category,
          priority: savedTicket.priority,
          createdByName: savedTicket.createdBy.name,
          createdByEmail: savedTicket.createdBy.email,
          createdByRole: savedTicket.createdBy.role,
          loanRef,
          clientName,
          attachments: cleanAttachments,
        }),
      ])
    }

    revalidatePath("/tickets")
    revalidatePath("/", "layout")

    return {
      success: true,
      ticketId: savedTicket.id,
      ticketCode,
      isDraft: targetStatus === "DRAFT",
    }
  } catch (error: any) {
    console.error("Error saving support ticket:", error)
    return { error: error?.message || "Error al guardar el ticket." }
  }
}

export async function deleteTicket(ticketId: string) {
  try {
    const session = await getSession()
    if (!session || session.role === "INVESTOR") {
      return { error: "No autorizado" }
    }

    const existing = await prisma.supportTicket.findUnique({ where: { id: ticketId } })
    if (!existing) {
      return { error: "Ticket no encontrado" }
    }

    if (session.role !== "ADMIN" && (existing.createdById !== session.userId || existing.status !== "DRAFT")) {
      return { error: "Solo puedes eliminar tus propios borradores." }
    }

    await prisma.supportTicket.delete({ where: { id: ticketId } })

    revalidatePath("/tickets")
    revalidatePath("/", "layout")
    return { success: true }
  } catch (error: any) {
    console.error("Error deleting ticket:", error)
    return { error: "No se pudo eliminar el ticket." }
  }
}

export async function updateTicketStatus(ticketId: string, newStatus: string) {
  try {
    const session = await getSession()
    if (!session || session.role !== "ADMIN") {
      return { error: "Solo el administrador puede cambiar el estado de los tickets." }
    }

    const allowed = ["OPEN", "IN_PROGRESS", "RESOLVED", "CLOSED"]
    if (!allowed.includes(newStatus)) {
      return { error: "Estado de ticket no válido." }
    }

    const updated = await prisma.supportTicket.update({
      where: { id: ticketId },
      data: {
        status: newStatus,
        resolvedAt: newStatus === "RESOLVED" || newStatus === "CLOSED" ? new Date() : null,
      },
    })

    const operator = await getCurrentUserSummary()
    await notifyTicketUpdated({
      ticketCode: formatTicketCode(updated.ticketNumber),
      title: updated.title,
      status: newStatus,
      performedBy: operator.label,
    }).catch(console.error)

    revalidatePath("/tickets")
    revalidatePath("/", "layout")
    return { success: true }
  } catch (error: any) {
    console.error("Error updating ticket status:", error)
    return { error: "No se pudo actualizar el estado del ticket." }
  }
}

export async function addTicketComment(
  ticketId: string,
  message: string,
  attachment?: TicketAttachment | null
) {
  try {
    const session = await getSession()
    if (!session || session.role === "INVESTOR") {
      return { error: "No autorizado" }
    }

    const cleanMsg = (message || "").trim()
    if (!cleanMsg && !attachment) {
      return { error: "Escribe un mensaje o adjunta una captura." }
    }

    const ticket = await prisma.supportTicket.findUnique({ where: { id: ticketId } })
    if (!ticket) {
      return { error: "Ticket no encontrado." }
    }
    if (ticket.status === "DRAFT") {
      return { error: "Primero debes enviar el borrador antes de agregar respuestas." }
    }
    if (session.role !== "ADMIN" && ticket.createdById !== session.userId) {
      return { error: "No tienes acceso a este ticket." }
    }

    await prisma.ticketComment.create({
      data: {
        ticketId,
        authorId: session.userId,
        message: cleanMsg || "(Captura adjunta)",
        attachmentData: attachment?.dataUrl || null,
        attachmentName: attachment?.name || null,
      },
    })

    // Si el Admin responde a un ticket OPEN, pasarlo automáticamente a IN_PROGRESS para mejor seguimiento
    if (session.role === "ADMIN" && ticket.status === "OPEN") {
      await prisma.supportTicket.update({
        where: { id: ticketId },
        data: { status: "IN_PROGRESS" },
      })
    }

    const operator = await getCurrentUserSummary()
    await notifyTicketUpdated({
      ticketCode: formatTicketCode(ticket.ticketNumber),
      title: ticket.title,
      status: session.role === "ADMIN" && ticket.status === "OPEN" ? "IN_PROGRESS" : ticket.status,
      performedBy: operator.label,
      comment: cleanMsg || "Adjuntó una captura de pantalla",
    }).catch(console.error)

    revalidatePath("/tickets")
    revalidatePath("/", "layout")
    return { success: true }
  } catch (error: any) {
    console.error("Error adding ticket comment:", error)
    return { error: "No se pudo guardar la respuesta." }
  }
}
