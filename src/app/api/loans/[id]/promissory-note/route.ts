import { NextRequest, NextResponse } from "next/server"
import { revalidatePath } from "next/cache"
import { prisma } from "@/lib/prisma"
import { getSession, getCurrentUserSummary } from "@/lib/session"
import { notifyPromissoryNoteEvent } from "@/lib/telegram"
import {
  archivePromissoryNoteToTelegram,
  downloadArchivedPromissoryNote,
  extractTelegramFileId,
  isTelegramArchivedUrl,
} from "@/lib/promissoryArchive"

export const dynamic = "force-dynamic"
export const maxDuration = 60

const MAX_FILE_SIZE_BYTES = 10 * 1024 * 1024 // 10 MB

function inferMimeType(fileName: string, providedType?: string | null): string {
  const lower = fileName.toLowerCase()
  if (lower.endsWith(".pdf")) return "application/pdf"
  if (lower.endsWith(".png")) return "image/png"
  if (lower.endsWith(".jpg") || lower.endsWith(".jpeg")) return "image/jpeg"
  if (lower.endsWith(".webp")) return "image/webp"
  if (providedType && providedType !== "application/octet-stream") return providedType
  return "application/pdf"
}

export async function GET(
  req: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  try {
    const session = await getSession()
    if (!session) {
      return NextResponse.json({ error: "No autorizado" }, { status: 401 })
    }

    const { id: loanId } = await context.params
    const loan = await prisma.loan.findUnique({
      where: { id: loanId },
      select: {
        promissoryNoteUrl: true,
        promissoryNoteName: true,
        investors: { select: { investorId: true } },
      },
    })

    if (!loan || !loan.promissoryNoteUrl) {
      return NextResponse.json({ error: "Pagaré no encontrado" }, { status: 404 })
    }

    // Si es inversionista, verificar que participe en este préstamo
    if (session.role === "INVESTOR") {
      const hasAccess = loan.investors.some((inv) => inv.investorId === session.investorId)
      if (!hasAccess) {
        return NextResponse.json({ error: "Sin permisos para ver este documento" }, { status: 403 })
      }
    }

    const dataUrl = loan.promissoryNoteUrl
    let mimeType = inferMimeType(loan.promissoryNoteName || "pagare.pdf")
    let buffer: Buffer

    if (isTelegramArchivedUrl(dataUrl)) {
      const fileId = extractTelegramFileId(dataUrl)
      if (!fileId) {
        return NextResponse.json({ error: "Referencia de Telegram inválida" }, { status: 404 })
      }
      const downloaded = await downloadArchivedPromissoryNote(fileId)
      if (!downloaded) {
        return NextResponse.json(
          { error: "No se pudo recuperar el pagaré desde Telegram. Búscalo directamente en el grupo." },
          { status: 502 }
        )
      }
      buffer = downloaded.buffer
      mimeType = inferMimeType(loan.promissoryNoteName || downloaded.filePath)
    } else {
      let base64Data = dataUrl
      const match = dataUrl.match(/^data:([^;]+);base64,(.+)$/)
      if (match) {
        mimeType = match[1] || mimeType
        base64Data = match[2]
      }
      buffer = Buffer.from(base64Data, "base64")
    }
    const download = req.nextUrl.searchParams.get("download") === "1"
    const safeFileName = (loan.promissoryNoteName || `pagare_${loanId.slice(-6)}.pdf`).replace(/[^\w.\-\s()]/g, "_")

    return new NextResponse(new Uint8Array(buffer), {
      status: 200,
      headers: {
        "Content-Type": mimeType,
        "Content-Length": String(buffer.length),
        "Content-Disposition": `${download ? "attachment" : "inline"}; filename="${safeFileName}"`,
        "Cache-Control": "private, max-age=300",
      },
    })
  } catch (error: any) {
    console.error("Error serving promissory note:", error)
    return NextResponse.json(
      { error: "Error al cargar el pagaré" },
      { status: 500 }
    )
  }
}

export async function POST(
  req: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  try {
    const session = await getSession()
    if (!session || session.role === "INVESTOR") {
      return NextResponse.json(
        { error: "No autorizado. Inicie sesión nuevamente." },
        { status: 401 }
      )
    }

    const { id: loanId } = await context.params
    const existingLoan = await prisma.loan.findUnique({
      where: { id: loanId },
      include: { client: true },
    })

    if (!existingLoan) {
      return NextResponse.json({ error: "Préstamo no encontrado." }, { status: 404 })
    }

    const contentType = req.headers.get("content-type") || ""
    let finalFileName = "pagare_firmado.pdf"
    let uploadedAt = new Date()

    if (contentType.includes("multipart/form-data")) {
      // Subida directa binaria (sin sobrecarga Base64 en el request HTTP)
      const formData = await req.formData()
      const file = formData.get("file") as File | null

      if (!file) {
        return NextResponse.json({ error: "No se recibió ningún archivo." }, { status: 400 })
      }

      if (file.size === 0) {
        return NextResponse.json({ error: "El archivo está vacío." }, { status: 400 })
      }

      if (file.size > MAX_FILE_SIZE_BYTES) {
        return NextResponse.json({ error: "El archivo supera el límite de 10MB." }, { status: 400 })
      }

      finalFileName = file.name || "pagare_firmado.pdf"
      const mimeType = inferMimeType(finalFileName, file.type)
      const arrayBuffer = await file.arrayBuffer()
      const base64 = Buffer.from(arrayBuffer).toString("base64")
      const fileDataUrl = `data:${mimeType};base64,${base64}`

      await prisma.loan.update({
        where: { id: loanId },
        data: {
          promissoryNoteUrl: fileDataUrl,
          promissoryNoteName: finalFileName,
          promissoryNoteUploadedAt: uploadedAt,
        },
      })
    } else {
      // Subida por fragmentos (chunks) para archivos grandes (> 3 MB hasta 10 MB)
      const body = await req.json()
      const { chunk, chunkIndex, totalChunks, fileName } = body as {
        chunk?: string
        chunkIndex?: number
        totalChunks?: number
        fileName?: string
      }

      if (
        typeof chunk !== "string" ||
        typeof chunkIndex !== "number" ||
        typeof totalChunks !== "number" ||
        !fileName
      ) {
        return NextResponse.json({ error: "Datos de carga incompletos." }, { status: 400 })
      }

      finalFileName = fileName

      if (chunkIndex === 0) {
        await prisma.loan.update({
          where: { id: loanId },
          data: {
            promissoryNoteUrl: chunk,
            promissoryNoteName: finalFileName,
            promissoryNoteUploadedAt: uploadedAt,
          },
        })
      } else {
        await prisma.$executeRaw`
          UPDATE "Loan"
          SET "promissoryNoteUrl" = COALESCE("promissoryNoteUrl", '') || ${chunk},
              "updatedAt" = NOW()
          WHERE "id" = ${loanId}
        `
      }

      // Si aún faltan fragmentos, responder para recibir el siguiente
      if (chunkIndex < totalChunks - 1) {
        return NextResponse.json({
          success: true,
          partial: true,
          chunkIndex,
          totalChunks,
        })
      }

      // Último fragmento: confirmar metadatos finales
      await prisma.loan.update({
        where: { id: loanId },
        data: {
          promissoryNoteName: finalFileName,
          promissoryNoteUploadedAt: uploadedAt,
        },
      })
    }

    // Registrar auditoría sin bloquear la respuesta si hay discrepancia de userId
    try {
      await prisma.auditLog.create({
        data: {
          userId: session.userId,
          action: "UPLOAD_PROMISSORY_NOTE",
          entityType: "Loan",
          entityId: loanId,
          details: JSON.stringify({
            fileName: finalFileName,
            client: `${existingLoan.client.firstName} ${existingLoan.client.lastName}`,
          }),
        },
      })
    } catch (auditErr) {
      console.error("AuditLog warning on uploadPromissoryNote:", auditErr)
    }

    // Si el préstamo ya está finalizado (PAID), archivarlo inmediatamente en Telegram y liberar espacio en BD
    let archivedInTelegram = false
    if (existingLoan.status === "PAID") {
      const archiveRes = await archivePromissoryNoteToTelegram(
        loanId,
        "Pagaré cargado en préstamo ya finalizado"
      )
      archivedInTelegram = archiveRes.archived
    } else {
      // Notificar en Telegram (Rodolfo) para préstamos activos
      try {
        const operator = await getCurrentUserSummary()
        await notifyPromissoryNoteEvent({
          loanId,
          clientName: `${existingLoan.client.firstName} ${existingLoan.client.lastName}`,
          action: "UPLOADED",
          fileName: finalFileName,
          performedBy: operator.label,
        })
      } catch (tgErr) {
        console.error("Telegram notify warning on uploadPromissoryNote:", tgErr)
      }
    }

    revalidatePath(`/prestamos/${loanId}`)
    revalidatePath("/prestamos")

    return NextResponse.json({
      success: true,
      fileName: finalFileName,
      uploadedAt: uploadedAt.toISOString(),
      archivedInTelegram,
      url: `/api/loans/${loanId}/promissory-note?v=${uploadedAt.getTime()}`,
    })
  } catch (error: any) {
    console.error("Error uploading promissory note via API:", error)
    return NextResponse.json(
      { error: error?.message || "Error al guardar el pagaré firmado." },
      { status: 500 }
    )
  }
}

export async function DELETE(
  _req: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  try {
    const session = await getSession()
    if (!session || session.role === "INVESTOR") {
      return NextResponse.json({ error: "No autorizado" }, { status: 401 })
    }

    const { id: loanId } = await context.params
    const updatedLoan = await prisma.loan.update({
      where: { id: loanId },
      data: {
        promissoryNoteUrl: null,
        promissoryNoteName: null,
        promissoryNoteUploadedAt: null,
      },
      include: { client: true },
    })

    try {
      await prisma.auditLog.create({
        data: {
          userId: session.userId,
          action: "DELETE_PROMISSORY_NOTE",
          entityType: "Loan",
          entityId: loanId,
          details: JSON.stringify({ loanId }),
        },
      })
    } catch (auditErr) {
      console.error("AuditLog warning on deletePromissoryNote:", auditErr)
    }

    try {
      const operator = await getCurrentUserSummary()
      await notifyPromissoryNoteEvent({
        loanId,
        clientName: `${updatedLoan.client.firstName} ${updatedLoan.client.lastName}`,
        action: "DELETED",
        performedBy: operator.label,
      })
    } catch (tgErr) {
      console.error("Telegram notify warning on deletePromissoryNote:", tgErr)
    }

    revalidatePath(`/prestamos/${loanId}`)
    revalidatePath("/prestamos")

    return NextResponse.json({ success: true })
  } catch (error: any) {
    console.error("Error deleting promissory note via API:", error)
    return NextResponse.json({ error: "Error al eliminar el pagaré" }, { status: 500 })
  }
}
