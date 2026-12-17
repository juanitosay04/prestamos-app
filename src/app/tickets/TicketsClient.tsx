"use client"

import { useState, useEffect, useRef } from "react"
import { createPortal } from "react-dom"
import Link from "next/link"
import { useRouter } from "next/navigation"
import {
  LifeBuoy,
  Plus,
  Search,
  Clock,
  CheckCircle2,
  AlertTriangle,
  FileEdit,
  Send,
  Save,
  Trash2,
  ImagePlus,
  X,
  MessageSquare,
  ExternalLink,
  Loader2,
  ClipboardPaste,
  Maximize2,
  User as UserIcon,
} from "lucide-react"
import toast from "react-hot-toast"
import {
  SerializedTicket,
  TicketAttachment,
  saveTicket,
  deleteTicket,
  updateTicketStatus,
  addTicketComment,
} from "@/app/actions/ticket"

interface LoanOption {
  id: string
  ref: string
  clientName: string
  status: string
  principalPesos: number
}

const CATEGORIES = [
  { value: "BUG", label: "🐛 Error en la página" },
  { value: "PAYMENT", label: "💰 Pago / Cuota / Mora" },
  { value: "PDF", label: "🧾 Desglose o PDF" },
  { value: "COMPLAINT", label: "⚠️ Molestia / Queja" },
  { value: "SUGGESTION", label: "💡 Sugerencia / Mejora" },
  { value: "OTHER", label: "📌 Otro" },
]

const PRIORITIES = [
  { value: "LOW", label: "Baja", badge: "bg-emerald-500/10 text-emerald-400 border-emerald-500/20" },
  { value: "MEDIUM", label: "Media", badge: "bg-amber-500/10 text-amber-400 border-amber-500/20" },
  { value: "HIGH", label: "Alta", badge: "bg-orange-500/15 text-orange-400 border-orange-500/30" },
  { value: "URGENT", label: "Urgente", badge: "bg-rose-500/20 text-rose-400 border-rose-500/40" },
]

const STATUS_META: Record<string, { label: string; badge: string }> = {
  DRAFT: { label: "Borrador", badge: "bg-slate-500/15 text-slate-300 border-slate-400/30" },
  OPEN: { label: "Abierto", badge: "bg-rose-500/15 text-rose-400 border-rose-500/30" },
  IN_PROGRESS: { label: "En Revisión", badge: "bg-amber-500/15 text-amber-300 border-amber-500/30" },
  RESOLVED: { label: "Resuelto", badge: "bg-emerald-500/15 text-emerald-400 border-emerald-500/30" },
  CLOSED: { label: "Cerrado", badge: "bg-slate-600/20 text-slate-400 border-slate-500/30" },
}

const LOCAL_DRAFT_STORAGE_KEY = "jyj_ticket_quick_draft_v1"

/**
 * Comprime imágenes grandes (capturas de pantalla) en el navegador para subida rápida y ligera
 */
async function compressImageFile(file: File): Promise<TicketAttachment> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onerror = () => reject(new Error("No se pudo leer la imagen."))
    reader.onload = (e) => {
      const originalDataUrl = e.target?.result as string
      if (!originalDataUrl) {
        reject(new Error("Imagen vacía."))
        return
      }

      const img = new Image()
      img.onload = () => {
        const MAX_DIM = 1600
        let { width, height } = img
        if (width > MAX_DIM || height > MAX_DIM) {
          const ratio = Math.min(MAX_DIM / width, MAX_DIM / height)
          width = Math.round(width * ratio)
          height = Math.round(height * ratio)
        }
        const canvas = document.createElement("canvas")
        canvas.width = width
        canvas.height = height
        const ctx = canvas.getContext("2d")
        if (!ctx) {
          resolve({ name: file.name || "captura.png", dataUrl: originalDataUrl })
          return
        }
        ctx.drawImage(img, 0, 0, width, height)
        const compressed = canvas.toDataURL("image/jpeg", 0.82)
        const baseName = (file.name || `captura_${Date.now()}.jpg`).replace(/\.[^.]+$/, "") + ".jpg"
        resolve({
          name: baseName,
          dataUrl: compressed.length < originalDataUrl.length ? compressed : originalDataUrl,
        })
      }
      img.onerror = () => resolve({ name: file.name || "captura.png", dataUrl: originalDataUrl })
      img.src = originalDataUrl
    }
    reader.readAsDataURL(file)
  })
}

function formatColDateTime(iso: string) {
  return new Date(iso).toLocaleString("es-CO", {
    timeZone: "America/Bogota",
    day: "2-digit",
    month: "short",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  })
}

export function TicketsClient({
  initialTickets,
  loanOptions,
  currentUser,
  initialSelectedId,
  openNewOnLoad,
}: {
  initialTickets: SerializedTicket[]
  loanOptions: LoanOption[]
  currentUser: { id: string; name: string; role: string }
  initialSelectedId: string | null
  openNewOnLoad?: boolean
}) {
  const router = useRouter()
  const isAdmin = currentUser.role === "ADMIN"

  const [tickets, setTickets] = useState<SerializedTicket[]>(initialTickets)
  const [statusFilter, setStatusFilter] = useState<string>("ALL")
  const [priorityFilter, setPriorityFilter] = useState<string>("ALL")
  const [searchQuery, setSearchQuery] = useState("")
  const [mounted, setMounted] = useState(false)

  // Modal de Crear / Editar Borrador
  const [editorOpen, setEditorOpen] = useState(false)
  const [editingTicketId, setEditingTicketId] = useState<string | null>(null)
  const [title, setTitle] = useState("")
  const [description, setDescription] = useState("")
  const [category, setCategory] = useState("BUG")
  const [priority, setPriority] = useState("MEDIUM")
  const [loanId, setLoanId] = useState("")
  const [attachments, setAttachments] = useState<TicketAttachment[]>([])
  const [submitting, setSubmitting] = useState<"DRAFT" | "SEND" | null>(null)
  const fileInputRef = useRef<HTMLInputElement>(null)

  // Modal de Detalle de Ticket enviado
  const [selectedTicketId, setSelectedTicketId] = useState<string | null>(initialSelectedId)
  const [commentText, setCommentText] = useState("")
  const [commentAttachment, setCommentAttachment] = useState<TicketAttachment | null>(null)
  const [sendingComment, setSendingComment] = useState(false)
  const [updatingStatus, setUpdatingStatus] = useState(false)
  const [deletingId, setDeletingId] = useState<string | null>(null)
  const commentFileRef = useRef<HTMLInputElement>(null)

  // Visor de imagen ampliada
  const [lightboxImage, setLightboxImage] = useState<{ name: string; dataUrl: string } | null>(null)

  useEffect(() => {
    setMounted(true)
  }, [])

  useEffect(() => {
    setTickets(initialTickets)
  }, [initialTickets])

  // Si viene con ?new=1 abrir editor
  useEffect(() => {
    if (openNewOnLoad) {
      openNewTicketModal()
    }
  }, [openNewOnLoad])

  // Autoguardado local mientras redacta un ticket nuevo (para que no pierda nada si cambia de ventana para tomar capturas)
  useEffect(() => {
    if (!editorOpen || editingTicketId) return
    try {
      const hasContent = title.trim() || description.trim() || attachments.length > 0
      if (hasContent) {
        localStorage.setItem(
          LOCAL_DRAFT_STORAGE_KEY,
          JSON.stringify({ title, description, category, priority, loanId, attachments })
        )
      }
    } catch {
      // ignore quota error
    }
  }, [editorOpen, editingTicketId, title, description, category, priority, loanId, attachments])

  // Bloqueo de scroll / Escape en modales
  useEffect(() => {
    const handleKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        if (lightboxImage) setLightboxImage(null)
        else if (editorOpen) setEditorOpen(false)
        else if (selectedTicketId) setSelectedTicketId(null)
      }
    }
    if (editorOpen || selectedTicketId || lightboxImage) {
      window.addEventListener("keydown", handleKey)
    }
    return () => window.removeEventListener("keydown", handleKey)
  }, [editorOpen, selectedTicketId, lightboxImage])

  const openNewTicketModal = () => {
    setEditingTicketId(null)
    // Recuperar autoguardado local si el usuario salió a tomar una captura
    try {
      const saved = localStorage.getItem(LOCAL_DRAFT_STORAGE_KEY)
      if (saved) {
        const parsed = JSON.parse(saved)
        setTitle(parsed.title || "")
        setDescription(parsed.description || "")
        setCategory(parsed.category || "BUG")
        setPriority(parsed.priority || "MEDIUM")
        setLoanId(parsed.loanId || "")
        setAttachments(Array.isArray(parsed.attachments) ? parsed.attachments : [])
        setEditorOpen(true)
        return
      }
    } catch {}

    setTitle("")
    setDescription("")
    setCategory("BUG")
    setPriority("MEDIUM")
    setLoanId("")
    setAttachments([])
    setEditorOpen(true)
  }

  const openDraftEditor = (ticket: SerializedTicket) => {
    setEditingTicketId(ticket.id)
    setTitle(ticket.title === "Borrador sin asunto" ? "" : ticket.title)
    setDescription(ticket.description || "")
    setCategory(ticket.category || "BUG")
    setPriority(ticket.priority || "MEDIUM")
    setLoanId(ticket.loanId || "")
    setAttachments(ticket.attachments || [])
    setEditorOpen(true)
  }

  const handleAddFiles = async (files: FileList | File[]) => {
    const arr = Array.from(files)
    const remainingSlots = Math.max(0, 5 - attachments.length)
    if (remainingSlots === 0) {
      toast.error("Máximo 5 capturas por ticket.")
      return
    }

    const toProcess = arr.slice(0, remainingSlots)
    const newAtts: TicketAttachment[] = []
    for (const file of toProcess) {
      if (!file.type.startsWith("image/")) {
        toast.error(`"${file.name}" no es una imagen válida.`)
        continue
      }
      try {
        const compressed = await compressImageFile(file)
        newAtts.push(compressed)
      } catch (err: any) {
        toast.error(err?.message || "No se pudo procesar la captura.")
      }
    }

    if (newAtts.length > 0) {
      setAttachments((prev) => [...prev, ...newAtts])
      toast.success(`${newAtts.length} captura(s) agregada(s)`)
    }
  }

  // Pegar captura de pantalla con Ctrl + V dentro del editor
  const handleEditorPaste = async (e: React.ClipboardEvent) => {
    const items = e.clipboardData?.items
    if (!items) return
    const imageFiles: File[] = []
    for (let i = 0; i < items.length; i++) {
      if (items[i].type.startsWith("image/")) {
        const f = items[i].getAsFile()
        if (f) imageFiles.push(f)
      }
    }
    if (imageFiles.length > 0) {
      e.preventDefault()
      await handleAddFiles(imageFiles)
    }
  }

  // Pegar captura de pantalla con Ctrl + V dentro de una respuesta
  const handleCommentPaste = async (e: React.ClipboardEvent) => {
    const items = e.clipboardData?.items
    if (!items) return
    for (let i = 0; i < items.length; i++) {
      if (items[i].type.startsWith("image/")) {
        const f = items[i].getAsFile()
        if (f) {
          e.preventDefault()
          try {
            const compressed = await compressImageFile(f)
            setCommentAttachment(compressed)
            toast.success("Captura pegada en tu respuesta")
          } catch {
            toast.error("No se pudo pegar la captura")
          }
          break
        }
      }
    }
  }

  const handleSaveTicket = async (asDraft: boolean) => {
    setSubmitting(asDraft ? "DRAFT" : "SEND")
    const res = await saveTicket({
      ticketId: editingTicketId,
      title,
      description,
      category,
      priority,
      loanId: loanId || null,
      attachments,
      asDraft,
    })
    setSubmitting(null)

    if (res.error) {
      toast.error(res.error)
      return
    }

    // Limpiar autoguardado local
    try {
      localStorage.removeItem(LOCAL_DRAFT_STORAGE_KEY)
    } catch {}

    toast.success(
      asDraft
        ? `Borrador ${res.ticketCode} guardado. Puedes tomar tus capturas y volver a enviarlo cuando quieras.`
        : `¡Ticket ${res.ticketCode} enviado! Ya se notificó en la plataforma, en Telegram con Rodolfo y al correo.`
    )
    setEditorOpen(false)
    setEditingTicketId(null)
    router.refresh()
  }

  const handleDeleteTicket = async (id: string) => {
    if (!confirm("¿Seguro que deseas eliminar este elemento?")) return
    setDeletingId(id)
    const res = await deleteTicket(id)
    setDeletingId(null)

    if (res.error) {
      toast.error(res.error)
      return
    }
    toast.success("Eliminado correctamente")
    if (selectedTicketId === id) setSelectedTicketId(null)
    router.refresh()
  }

  const handleStatusChange = async (ticketId: string, newStatus: string) => {
    setUpdatingStatus(true)
    const res = await updateTicketStatus(ticketId, newStatus)
    setUpdatingStatus(false)
    if (res.error) {
      toast.error(res.error)
      return
    }
    toast.success(`Estado actualizado a ${STATUS_META[newStatus]?.label || newStatus}`)
    router.refresh()
  }

  const handleSendComment = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!selectedTicketId) return
    if (!commentText.trim() && !commentAttachment) return

    setSendingComment(true)
    const res = await addTicketComment(selectedTicketId, commentText, commentAttachment)
    setSendingComment(false)

    if (res.error) {
      toast.error(res.error)
      return
    }

    setCommentText("")
    setCommentAttachment(null)
    toast.success("Respuesta enviada")
    router.refresh()
  }

  // Estadísticas KPI
  const openCount = tickets.filter((t) => t.status === "OPEN").length
  const inProgressCount = tickets.filter((t) => t.status === "IN_PROGRESS").length
  const resolvedCount = tickets.filter((t) => t.status === "RESOLVED" || t.status === "CLOSED").length
  const draftsCount = tickets.filter((t) => t.status === "DRAFT").length

  const filteredTickets = tickets.filter((t) => {
    if (statusFilter === "ALL" && t.status === "DRAFT") {
      // En "Todos" mostramos todos incluidos borradores, o dejamos borradores visibles con su etiqueta
    }
    if (statusFilter === "RESOLVED_ALL") {
      if (t.status !== "RESOLVED" && t.status !== "CLOSED") return false
    } else if (statusFilter !== "ALL" && t.status !== statusFilter) {
      return false
    }
    if (priorityFilter !== "ALL" && t.priority !== priorityFilter) return false
    if (searchQuery.trim()) {
      const q = searchQuery.toLowerCase()
      const hay = `${t.ticketCode} ${t.title} ${t.description} ${t.createdByName} ${t.loanClientName || ""}`.toLowerCase()
      if (!hay.includes(q)) return false
    }
    return true
  })

  const selectedTicket = selectedTicketId
    ? tickets.find((t) => t.id === selectedTicketId) || null
    : null

  return (
    <div className="space-y-6 pb-10">
      {/* Encabezado */}
      <div className="flex flex-col md:flex-row justify-between items-start md:items-center gap-4">
        <div>
          <div className="flex items-center gap-2 mb-1">
            <span className="text-[11px] font-semibold text-indigo-400 uppercase tracking-widest font-mono flex items-center gap-1.5">
              <span className="h-1.5 w-1.5 rounded-full bg-indigo-400" />
              Mesa de Ayuda y Reportes
            </span>
          </div>
          <h1 className="text-2xl sm:text-3xl font-extrabold tracking-tight text-white flex items-center gap-2.5">
            <LifeBuoy className="h-7 w-7 text-indigo-400" />
            Tickets y Soporte
          </h1>
          <p className="text-xs sm:text-sm text-muted-foreground mt-1">
            {isAdmin
              ? "Bandeja centralizada de percances, mejoras y solicitudes del equipo. Cada ticket llega aquí, a Rodolfo en Telegram y a tu correo."
              : "Reporta percances, errores o molestias. Puedes guardar borradores mientras tomas capturas de pantalla antes de enviar."}
          </p>
        </div>

        <button
          onClick={openNewTicketModal}
          className="h-10 px-4 bg-gradient-to-r from-indigo-600 to-blue-600 hover:from-indigo-500 hover:to-blue-500 text-white rounded-xl text-xs font-bold transition-all shadow-lg shadow-indigo-500/25 border border-indigo-400/30 inline-flex items-center gap-2 active:scale-95"
        >
          <Plus className="h-4 w-4" />
          <span>Nuevo Ticket</span>
        </button>
      </div>

      {/* 4 Tarjetas KPI */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-4">
        <button
          onClick={() => setStatusFilter("OPEN")}
          className={`glass-panel rounded-2xl p-4 border text-left transition-all ${
            statusFilter === "OPEN" ? "border-rose-500/50 bg-rose-500/10" : "border-white/[0.08] hover:border-white/20"
          }`}
        >
          <div className="flex items-center justify-between">
            <span className="text-[11px] font-bold uppercase tracking-wider text-rose-400">Abiertos</span>
            <AlertTriangle className="h-4 w-4 text-rose-400" />
          </div>
          <p className="text-2xl font-black text-white font-mono mt-2">{openCount}</p>
          <p className="text-[10px] text-muted-foreground mt-0.5">Pendientes por revisar</p>
        </button>

        <button
          onClick={() => setStatusFilter("IN_PROGRESS")}
          className={`glass-panel rounded-2xl p-4 border text-left transition-all ${
            statusFilter === "IN_PROGRESS" ? "border-amber-500/50 bg-amber-500/10" : "border-white/[0.08] hover:border-white/20"
          }`}
        >
          <div className="flex items-center justify-between">
            <span className="text-[11px] font-bold uppercase tracking-wider text-amber-400">En Revisión</span>
            <Clock className="h-4 w-4 text-amber-400" />
          </div>
          <p className="text-2xl font-black text-white font-mono mt-2">{inProgressCount}</p>
          <p className="text-[10px] text-muted-foreground mt-0.5">En atención activa</p>
        </button>

        <button
          onClick={() => setStatusFilter("RESOLVED_ALL")}
          className={`glass-panel rounded-2xl p-4 border text-left transition-all ${
            statusFilter === "RESOLVED_ALL" ? "border-emerald-500/50 bg-emerald-500/10" : "border-white/[0.08] hover:border-white/20"
          }`}
        >
          <div className="flex items-center justify-between">
            <span className="text-[11px] font-bold uppercase tracking-wider text-emerald-400">Resueltos</span>
            <CheckCircle2 className="h-4 w-4 text-emerald-400" />
          </div>
          <p className="text-2xl font-black text-white font-mono mt-2">{resolvedCount}</p>
          <p className="text-[10px] text-muted-foreground mt-0.5">Solucionados y cerrados</p>
        </button>

        <button
          onClick={() => setStatusFilter("DRAFT")}
          className={`glass-panel rounded-2xl p-4 border text-left transition-all ${
            statusFilter === "DRAFT" ? "border-slate-400/50 bg-slate-500/15" : "border-white/[0.08] hover:border-white/20"
          }`}
        >
          <div className="flex items-center justify-between">
            <span className="text-[11px] font-bold uppercase tracking-wider text-slate-300">Mis Borradores</span>
            <FileEdit className="h-4 w-4 text-slate-300" />
          </div>
          <p className="text-2xl font-black text-white font-mono mt-2">{draftsCount}</p>
          <p className="text-[10px] text-muted-foreground mt-0.5">Sin enviar (privados)</p>
        </button>
      </div>

      {/* Filtros y Buscador */}
      <div className="glass-panel rounded-2xl p-4 border border-white/[0.08] flex flex-col md:flex-row gap-3 items-stretch md:items-center justify-between">
        <div className="flex flex-wrap items-center gap-1.5">
          {[
            { id: "ALL", label: "Todos" },
            { id: "OPEN", label: "Abiertos" },
            { id: "IN_PROGRESS", label: "En Revisión" },
            { id: "RESOLVED_ALL", label: "Resueltos" },
            { id: "DRAFT", label: `Borradores (${draftsCount})` },
          ].map((tab) => (
            <button
              key={tab.id}
              onClick={() => setStatusFilter(tab.id)}
              className={`px-3 py-1.5 rounded-xl text-xs font-semibold transition-all border ${
                statusFilter === tab.id
                  ? "bg-indigo-600/25 text-indigo-200 border-indigo-500/40"
                  : "bg-white/[0.03] text-muted-foreground border-white/[0.06] hover:text-white hover:bg-white/[0.06]"
              }`}
            >
              {tab.label}
            </button>
          ))}
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <select
            value={priorityFilter}
            onChange={(e) => setPriorityFilter(e.target.value)}
            className="h-9 bg-black/30 border border-white/10 rounded-xl px-3 text-xs text-white focus:outline-none focus:border-indigo-500"
          >
            <option value="ALL" className="bg-[#0D1320]">Todas las prioridades</option>
            {PRIORITIES.map((p) => (
              <option key={p.value} value={p.value} className="bg-[#0D1320]">
                Prioridad {p.label}
              </option>
            ))}
          </select>

          <div className="relative flex-1 sm:w-56">
            <Search className="h-3.5 w-3.5 text-muted-foreground absolute left-3 top-1/2 -translate-y-1/2" />
            <input
              type="text"
              placeholder="Buscar ticket..."
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              className="w-full h-9 bg-black/30 border border-white/10 rounded-xl pl-8 pr-3 text-xs text-white focus:outline-none focus:border-indigo-500"
            />
          </div>
        </div>
      </div>

      {/* Listado de Tickets */}
      <div className="space-y-3">
        {filteredTickets.length === 0 ? (
          <div className="glass-panel rounded-2xl p-12 border border-white/[0.08] text-center space-y-3">
            <div className="h-12 w-12 rounded-2xl bg-indigo-500/10 border border-indigo-500/20 text-indigo-400 flex items-center justify-center mx-auto">
              <LifeBuoy className="h-6 w-6" />
            </div>
            <div>
              <h3 className="text-sm font-bold text-white">No hay tickets en esta vista</h3>
              <p className="text-xs text-muted-foreground mt-1">
                {statusFilter === "DRAFT"
                  ? "No tienes borradores guardados. Cuando empieces un ticket puedes guardarlo en borrador para agregar capturas luego."
                  : "Cuando se reporte algún percance o sugerencia, aparecerá listado aquí."}
              </p>
            </div>
          </div>
        ) : (
          filteredTickets.map((ticket) => {
            const catMeta = CATEGORIES.find((c) => c.value === ticket.category)
            const prioMeta = PRIORITIES.find((p) => p.value === ticket.priority)
            const stMeta = STATUS_META[ticket.status] || STATUS_META.OPEN
            const isDraft = ticket.status === "DRAFT"

            return (
              <div
                key={ticket.id}
                onClick={() => {
                  if (isDraft) openDraftEditor(ticket)
                  else setSelectedTicketId(ticket.id)
                }}
                className={`glass-panel rounded-2xl p-4 sm:p-5 border transition-all cursor-pointer group ${
                  isDraft
                    ? "border-dashed border-slate-500/40 bg-slate-900/40 hover:border-indigo-400/50"
                    : "border-white/[0.08] hover:border-indigo-500/40 hover:bg-white/[0.03]"
                }`}
              >
                <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                  <div className="space-y-1.5 min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="text-[11px] font-mono font-bold text-indigo-300 bg-indigo-500/15 border border-indigo-500/30 px-2 py-0.5 rounded-md">
                        {ticket.ticketCode}
                      </span>
                      <span className={`text-[10px] font-bold px-2 py-0.5 rounded-full border ${stMeta.badge}`}>
                        {stMeta.label}
                      </span>
                      {prioMeta && (
                        <span className={`text-[10px] font-bold px-2 py-0.5 rounded-full border ${prioMeta.badge}`}>
                          {prioMeta.label}
                        </span>
                      )}
                      <span className="text-[11px] text-slate-300">
                        {catMeta?.label || ticket.category}
                      </span>
                    </div>

                    <h3 className="text-sm sm:text-base font-bold text-white group-hover:text-indigo-300 transition-colors truncate">
                      {ticket.title}
                    </h3>

                    <p className="text-xs text-muted-foreground line-clamp-2">
                      {ticket.description || (isDraft ? "Borrador sin descripción aún — haz clic para continuar editando." : "")}
                    </p>

                    <div className="flex flex-wrap items-center gap-x-4 gap-y-1 pt-1 text-[11px] text-muted-foreground">
                      <span className="inline-flex items-center gap-1">
                        <UserIcon className="h-3 w-3 text-indigo-400" />
                        <strong className="text-slate-300">{ticket.createdByName}</strong>
                        <span>({ticket.createdByRole === "ADMIN" ? "Admin/Socio" : "Secretaría"})</span>
                      </span>
                      <span>{formatColDateTime(ticket.createdAt)}</span>
                      {ticket.loanRef && (
                        <span className="text-blue-400 font-mono">
                          Préstamo #{ticket.loanRef} ({ticket.loanClientName})
                        </span>
                      )}
                      {ticket.attachments.length > 0 && (
                        <span className="text-emerald-400 font-medium">
                          🖼️ {ticket.attachments.length} captura(s)
                        </span>
                      )}
                      {ticket.comments.length > 0 && (
                        <span className="text-indigo-300 font-medium inline-flex items-center gap-1">
                          <MessageSquare className="h-3 w-3" /> {ticket.comments.length} respuesta(s)
                        </span>
                      )}
                    </div>
                  </div>

                  <div className="flex items-center gap-2 self-end sm:self-center flex-shrink-0">
                    {isDraft ? (
                      <>
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation()
                            openDraftEditor(ticket)
                          }}
                          className="h-8 px-3 rounded-xl bg-indigo-600/20 hover:bg-indigo-600/30 text-indigo-300 border border-indigo-500/30 text-xs font-bold inline-flex items-center gap-1.5"
                        >
                          <FileEdit className="h-3.5 w-3.5" />
                          Continuar Borrador
                        </button>
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation()
                            handleDeleteTicket(ticket.id)
                          }}
                          disabled={deletingId === ticket.id}
                          className="h-8 w-8 rounded-xl bg-rose-500/10 hover:bg-rose-500/20 text-rose-400 border border-rose-500/20 flex items-center justify-center"
                          title="Eliminar borrador"
                        >
                          {deletingId === ticket.id ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Trash2 className="h-3.5 w-3.5" />}
                        </button>
                      </>
                    ) : (
                      <span className="h-8 px-3 rounded-xl bg-white/[0.04] group-hover:bg-indigo-600/20 text-slate-300 group-hover:text-indigo-200 border border-white/10 text-xs font-semibold inline-flex items-center gap-1.5 transition-colors">
                        Ver Detalle
                      </span>
                    )}
                  </div>
                </div>
              </div>
            )
          })
        )}
      </div>

      {/* MODAL 1: CREAR / EDITAR BORRADOR DE TICKET */}
      {mounted && editorOpen && createPortal(
        <div
          onClick={(e) => {
            if (e.target === e.currentTarget && !submitting) setEditorOpen(false)
          }}
          onPaste={handleEditorPaste}
          className="fixed inset-0 z-[99999] flex items-center justify-center bg-black/85 backdrop-blur-md p-3 sm:p-5 overflow-hidden animate-in fade-in duration-200"
        >
          <div className="bg-[#0A0F1D] w-full max-w-2xl max-h-[92vh] rounded-2xl border border-white/15 shadow-2xl overflow-hidden flex flex-col">
            <div className="px-5 py-4 border-b border-white/10 bg-[#0D1424] flex items-center justify-between">
              <div>
                <h2 className="text-base font-bold text-white flex items-center gap-2">
                  <LifeBuoy className="h-5 w-5 text-indigo-400" />
                  {editingTicketId ? "Continuar Borrador de Ticket" : "Nuevo Ticket de Soporte / Percance"}
                </h2>
                <p className="text-[11px] text-muted-foreground mt-0.5">
                  Puedes guardar como borrador para tomar capturas y volver después, o pegar capturas directo con <kbd className="bg-white/10 px-1.5 py-0.5 rounded text-[10px] text-white font-mono">Ctrl + V</kbd>.
                </p>
              </div>
              <button
                type="button"
                onClick={() => setEditorOpen(false)}
                className="h-8 w-8 rounded-xl bg-white/5 hover:bg-white/10 text-muted-foreground hover:text-white flex items-center justify-center"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <div className="flex-1 overflow-y-auto p-5 space-y-4">
              {/* Categoría y Prioridad */}
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                <div className="space-y-1.5">
                  <label className="text-xs font-semibold text-slate-300">Categoría</label>
                  <select
                    value={category}
                    onChange={(e) => setCategory(e.target.value)}
                    className="w-full h-10 bg-black/40 border border-white/10 rounded-xl px-3 text-xs text-white focus:outline-none focus:border-indigo-500"
                  >
                    {CATEGORIES.map((c) => (
                      <option key={c.value} value={c.value} className="bg-[#0D1320]">
                        {c.label}
                      </option>
                    ))}
                  </select>
                </div>

                <div className="space-y-1.5">
                  <label className="text-xs font-semibold text-slate-300">Prioridad</label>
                  <div className="grid grid-cols-4 gap-1.5">
                    {PRIORITIES.map((p) => (
                      <button
                        key={p.value}
                        type="button"
                        onClick={() => setPriority(p.value)}
                        className={`h-10 rounded-xl text-[11px] font-bold border transition-all ${
                          priority === p.value
                            ? p.badge + " ring-1 ring-white/30"
                            : "bg-black/30 text-muted-foreground border-white/10 hover:text-white"
                        }`}
                      >
                        {p.label}
                      </button>
                    ))}
                  </div>
                </div>
              </div>

              {/* Asunto */}
              <div className="space-y-1.5">
                <label className="text-xs font-semibold text-slate-300">Asunto *</label>
                <input
                  type="text"
                  placeholder="Ej: No me aparece la mora en el PDF de Juan Pérez"
                  value={title}
                  onChange={(e) => setTitle(e.target.value)}
                  className="w-full h-10 bg-black/40 border border-white/10 rounded-xl px-3.5 text-xs text-white focus:outline-none focus:border-indigo-500"
                />
              </div>

              {/* Préstamo relacionado (Opcional) */}
              <div className="space-y-1.5">
                <label className="text-xs font-semibold text-slate-300">
                  Préstamo relacionado <span className="text-muted-foreground font-normal">(Opcional)</span>
                </label>
                <select
                  value={loanId}
                  onChange={(e) => setLoanId(e.target.value)}
                  className="w-full h-10 bg-black/40 border border-white/10 rounded-xl px-3 text-xs text-white focus:outline-none focus:border-indigo-500"
                >
                  <option value="" className="bg-[#0D1320]">Ninguno / Problema general</option>
                  {loanOptions.map((l) => (
                    <option key={l.id} value={l.id} className="bg-[#0D1320]">
                      #{l.ref} — {l.clientName} (${l.principalPesos.toLocaleString("es-CO")})
                    </option>
                  ))}
                </select>
              </div>

              {/* Descripción */}
              <div className="space-y-1.5">
                <label className="text-xs font-semibold text-slate-300">Descripción del percance o solicitud *</label>
                <textarea
                  rows={4}
                  placeholder="Explica qué ocurrió, qué estabas haciendo y qué esperabas ver..."
                  value={description}
                  onChange={(e) => setDescription(e.target.value)}
                  className="w-full bg-black/40 border border-white/10 rounded-xl p-3.5 text-xs text-white focus:outline-none focus:border-indigo-500 resize-y"
                />
              </div>

              {/* Zona de Capturas de Pantalla */}
              <div className="space-y-2.5">
                <div className="flex items-center justify-between">
                  <label className="text-xs font-semibold text-slate-300 flex items-center gap-1.5">
                    <ImagePlus className="h-3.5 w-3.5 text-indigo-400" />
                    Capturas de Pantalla ({attachments.length}/5)
                  </label>
                  <span className="text-[10px] text-indigo-300 flex items-center gap-1">
                    <ClipboardPaste className="h-3 w-3" /> También puedes pegar con Ctrl + V
                  </span>
                </div>

                <input
                  type="file"
                  ref={fileInputRef}
                  accept="image/*"
                  multiple
                  className="hidden"
                  onChange={(e) => {
                    if (e.target.files) handleAddFiles(e.target.files)
                    e.target.value = ""
                  }}
                />

                <div
                  onClick={() => fileInputRef.current?.click()}
                  onDragOver={(e) => e.preventDefault()}
                  onDrop={(e) => {
                    e.preventDefault()
                    if (e.dataTransfer.files) handleAddFiles(e.dataTransfer.files)
                  }}
                  className="border-2 border-dashed border-white/10 hover:border-indigo-500/40 bg-white/[0.01] hover:bg-white/[0.03] rounded-xl p-4 text-center cursor-pointer transition-all"
                >
                  <p className="text-xs text-slate-300 font-medium">
                    Haz clic para subir capturas, arrástralas aquí o presiona <strong className="text-indigo-300">Ctrl + V</strong>
                  </p>
                  <p className="text-[10px] text-muted-foreground mt-0.5">
                    ¿Necesitas ir a otra pestaña a tomar la foto? Dale abajo a <strong>"Guardar Borrador"</strong> y vuelve cuando quieras.
                  </p>
                </div>

                {attachments.length > 0 && (
                  <div className="grid grid-cols-2 sm:grid-cols-3 gap-2.5">
                    {attachments.map((att, idx) => (
                      <div key={idx} className="relative group rounded-xl overflow-hidden border border-white/10 bg-black/40 aspect-video">
                        <img
                          src={att.dataUrl}
                          alt={att.name}
                          onClick={() => setLightboxImage(att)}
                          className="w-full h-full object-cover cursor-pointer"
                        />
                        <button
                          type="button"
                          onClick={() => setAttachments((prev) => prev.filter((_, i) => i !== idx))}
                          className="absolute top-1.5 right-1.5 h-6 w-6 rounded-full bg-rose-600/90 hover:bg-rose-500 text-white flex items-center justify-center shadow-lg"
                          title="Quitar captura"
                        >
                          <X className="h-3.5 w-3.5" />
                        </button>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </div>

            {/* Footer con Guardar Borrador vs Enviar Ticket */}
            <div className="px-5 py-4 border-t border-white/10 bg-[#0D1424] flex flex-wrap items-center justify-between gap-3">
              <button
                type="button"
                onClick={() => setEditorOpen(false)}
                disabled={Boolean(submitting)}
                className="h-9 px-4 rounded-xl bg-white/5 hover:bg-white/10 text-slate-300 text-xs font-semibold transition-colors"
              >
                Cancelar
              </button>

              <div className="flex items-center gap-2.5">
                <button
                  type="button"
                  onClick={() => handleSaveTicket(true)}
                  disabled={Boolean(submitting)}
                  className="h-9 px-4 rounded-xl bg-slate-700/60 hover:bg-slate-700 text-slate-100 border border-white/15 text-xs font-bold inline-flex items-center gap-1.5 transition-all disabled:opacity-50"
                >
                  {submitting === "DRAFT" ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Save className="h-3.5 w-3.5" />}
                  <span>Guardar Borrador</span>
                </button>

                <button
                  type="button"
                  onClick={() => handleSaveTicket(false)}
                  disabled={Boolean(submitting)}
                  className="h-9 px-5 rounded-xl bg-gradient-to-r from-indigo-600 to-blue-600 hover:from-indigo-500 hover:to-blue-500 text-white text-xs font-bold inline-flex items-center gap-1.5 shadow-lg shadow-indigo-500/20 transition-all disabled:opacity-50"
                >
                  {submitting === "SEND" ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Send className="h-3.5 w-3.5" />}
                  <span>Enviar Ticket</span>
                </button>
              </div>
            </div>
          </div>
        </div>,
        document.body
      )}

      {/* MODAL 2: DETALLE DE TICKET + RESPUESTAS */}
      {mounted && selectedTicket && createPortal(
        <div
          onClick={(e) => {
            if (e.target === e.currentTarget) setSelectedTicketId(null)
          }}
          className="fixed inset-0 z-[99999] flex items-center justify-center bg-black/85 backdrop-blur-md p-3 sm:p-5 overflow-hidden animate-in fade-in duration-200"
        >
          <div className="bg-[#0A0F1D] w-full max-w-3xl max-h-[92vh] rounded-2xl border border-white/15 shadow-2xl overflow-hidden flex flex-col">
            {/* Header */}
            <div className="px-5 py-4 border-b border-white/10 bg-[#0D1424] flex items-start justify-between gap-3">
              <div className="space-y-1 min-w-0">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="text-xs font-mono font-bold text-indigo-300 bg-indigo-500/15 border border-indigo-500/30 px-2 py-0.5 rounded-md">
                    {selectedTicket.ticketCode}
                  </span>
                  <span className={`text-[10px] font-bold px-2 py-0.5 rounded-full border ${(STATUS_META[selectedTicket.status] || STATUS_META.OPEN).badge}`}>
                    {(STATUS_META[selectedTicket.status] || STATUS_META.OPEN).label}
                  </span>
                  <span className={`text-[10px] font-bold px-2 py-0.5 rounded-full border ${(PRIORITIES.find((p) => p.value === selectedTicket.priority) || PRIORITIES[1]).badge}`}>
                    {(PRIORITIES.find((p) => p.value === selectedTicket.priority) || PRIORITIES[1]).label}
                  </span>
                </div>
                <h2 className="text-base font-bold text-white">{selectedTicket.title}</h2>
                <p className="text-[11px] text-muted-foreground">
                  Reportado por <strong className="text-slate-200">{selectedTicket.createdByName}</strong> ({selectedTicket.createdByRole === "ADMIN" ? "Admin/Socio" : "Secretaría"}) • {formatColDateTime(selectedTicket.createdAt)}
                </p>
              </div>

              <button
                type="button"
                onClick={() => setSelectedTicketId(null)}
                className="h-8 w-8 rounded-xl bg-white/5 hover:bg-white/10 text-muted-foreground hover:text-white flex items-center justify-center flex-shrink-0"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            {/* Controles de Estado (Solo Admin) */}
            {isAdmin && (
              <div className="px-5 py-3 border-b border-white/[0.06] bg-white/[0.02] flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="text-[11px] text-muted-foreground font-semibold mr-1">Cambiar estado:</span>
                  {["OPEN", "IN_PROGRESS", "RESOLVED", "CLOSED"].map((st) => (
                    <button
                      key={st}
                      type="button"
                      disabled={updatingStatus || selectedTicket.status === st}
                      onClick={() => handleStatusChange(selectedTicket.id, st)}
                      className={`px-2.5 py-1 rounded-lg text-[11px] font-bold border transition-all disabled:opacity-60 ${
                        selectedTicket.status === st
                          ? STATUS_META[st].badge + " ring-1 ring-white/30"
                          : "bg-black/30 text-slate-400 border-white/10 hover:text-white"
                      }`}
                    >
                      {STATUS_META[st].label}
                    </button>
                  ))}
                </div>

                <button
                  type="button"
                  onClick={() => handleDeleteTicket(selectedTicket.id)}
                  disabled={deletingId === selectedTicket.id}
                  className="text-[11px] text-rose-400 hover:text-rose-300 inline-flex items-center gap-1 px-2 py-1 rounded-lg hover:bg-rose-500/10"
                >
                  <Trash2 className="h-3.5 w-3.5" /> Eliminar
                </button>
              </div>
            )}

            {/* Cuerpo */}
            <div className="flex-1 overflow-y-auto p-5 space-y-5">
              {/* Préstamo asociado */}
              {selectedTicket.loanId && (
                <div className="p-3 rounded-xl bg-blue-500/10 border border-blue-500/20 flex items-center justify-between gap-3">
                  <div className="text-xs text-blue-200">
                    Préstamo vinculado: <strong className="font-mono">#{selectedTicket.loanRef}</strong> — {selectedTicket.loanClientName}
                  </div>
                  <Link
                    href={`/prestamos/${selectedTicket.loanId}`}
                    onClick={() => setSelectedTicketId(null)}
                    className="text-xs font-bold text-blue-300 hover:text-white inline-flex items-center gap-1 bg-blue-600/30 px-2.5 py-1 rounded-lg"
                  >
                    Abrir Préstamo <ExternalLink className="h-3 w-3" />
                  </Link>
                </div>
              )}

              {/* Descripción */}
              <div className="bg-white/[0.03] border border-white/[0.08] rounded-xl p-4 space-y-2">
                <span className="text-[10px] uppercase tracking-wider font-bold text-slate-400">
                  Descripción
                </span>
                <p className="text-xs sm:text-sm text-slate-100 whitespace-pre-wrap leading-relaxed">
                  {selectedTicket.description}
                </p>
              </div>

              {/* Capturas adjuntas */}
              {selectedTicket.attachments.length > 0 && (
                <div className="space-y-2">
                  <span className="text-[10px] uppercase tracking-wider font-bold text-slate-400">
                    Capturas Adjuntas ({selectedTicket.attachments.length})
                  </span>
                  <div className="grid grid-cols-2 sm:grid-cols-3 gap-3">
                    {selectedTicket.attachments.map((att, idx) => (
                      <div
                        key={idx}
                        onClick={() => setLightboxImage(att)}
                        className="relative group rounded-xl overflow-hidden border border-white/10 bg-black/40 aspect-video cursor-pointer"
                      >
                        <img src={att.dataUrl} alt={att.name} className="w-full h-full object-cover" />
                        <div className="absolute inset-0 bg-black/40 opacity-0 group-hover:opacity-100 transition-opacity flex items-center justify-center">
                          <Maximize2 className="h-5 w-5 text-white" />
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              )}

              {/* Hilo de Comentarios / Respuestas */}
              <div className="space-y-3 pt-2 border-t border-white/[0.06]">
                <h4 className="text-xs font-bold text-slate-300 uppercase tracking-wider flex items-center gap-1.5">
                  <MessageSquare className="h-3.5 w-3.5 text-indigo-400" />
                  Seguimiento y Respuestas ({selectedTicket.comments.length})
                </h4>

                {selectedTicket.comments.length === 0 ? (
                  <p className="text-xs text-muted-foreground italic">
                    Aún no hay respuestas en este ticket.
                  </p>
                ) : (
                  <div className="space-y-2.5">
                    {selectedTicket.comments.map((c) => {
                      const isAuthorAdmin = c.authorRole === "ADMIN"
                      return (
                        <div
                          key={c.id}
                          className={`p-3.5 rounded-xl border text-xs space-y-2 ${
                            isAuthorAdmin
                              ? "bg-indigo-500/10 border-indigo-500/25"
                              : "bg-white/[0.03] border-white/[0.07]"
                          }`}
                        >
                          <div className="flex items-center justify-between gap-2">
                            <span className="font-bold text-white flex items-center gap-1.5">
                              {c.authorName}
                              <span className={`text-[9px] px-1.5 py-0.5 rounded font-bold ${
                                isAuthorAdmin ? "bg-indigo-500/20 text-indigo-300" : "bg-slate-600/30 text-slate-300"
                              }`}>
                                {isAuthorAdmin ? "Admin / Soporte" : "Secretaría"}
                              </span>
                            </span>
                            <span className="text-[10px] text-muted-foreground">{formatColDateTime(c.createdAt)}</span>
                          </div>
                          <p className="text-slate-200 whitespace-pre-wrap leading-relaxed">{c.message}</p>
                          {c.attachmentData && (
                            <img
                              src={c.attachmentData}
                              alt={c.attachmentName || "Captura"}
                              onClick={() =>
                                setLightboxImage({
                                  name: c.attachmentName || "Captura",
                                  dataUrl: c.attachmentData!,
                                })
                              }
                              className="max-h-48 rounded-lg border border-white/10 cursor-pointer hover:opacity-90"
                            />
                          )}
                        </div>
                      )
                    })}
                  </div>
                )}
              </div>
            </div>

            {/* Caja para responder */}
            <form
              onSubmit={handleSendComment}
              onPaste={handleCommentPaste}
              className="p-4 border-t border-white/10 bg-[#0D1424] space-y-2.5"
            >
              {commentAttachment && (
                <div className="flex items-center gap-2 bg-white/5 border border-white/10 rounded-lg p-2">
                  <img src={commentAttachment.dataUrl} alt={commentAttachment.name} className="h-10 w-14 object-cover rounded" />
                  <span className="text-[11px] text-slate-300 truncate flex-1">{commentAttachment.name}</span>
                  <button
                    type="button"
                    onClick={() => setCommentAttachment(null)}
                    className="p-1 text-rose-400 hover:text-rose-300"
                  >
                    <X className="h-3.5 w-3.5" />
                  </button>
                </div>
              )}

              <div className="flex items-center gap-2">
                <input
                  type="file"
                  ref={commentFileRef}
                  accept="image/*"
                  className="hidden"
                  onChange={async (e) => {
                    const f = e.target.files?.[0]
                    e.target.value = ""
                    if (f) {
                      try {
                        const compressed = await compressImageFile(f)
                        setCommentAttachment(compressed)
                      } catch {
                        toast.error("No se pudo adjuntar la imagen")
                      }
                    }
                  }}
                />
                <button
                  type="button"
                  onClick={() => commentFileRef.current?.click()}
                  title="Adjuntar captura (o presiona Ctrl+V)"
                  className="h-10 w-10 rounded-xl bg-white/5 hover:bg-white/10 border border-white/10 text-slate-300 flex items-center justify-center flex-shrink-0"
                >
                  <ImagePlus className="h-4 w-4" />
                </button>
                <input
                  type="text"
                  placeholder="Escribe una respuesta o pega una captura con Ctrl+V..."
                  value={commentText}
                  onChange={(e) => setCommentText(e.target.value)}
                  className="flex-1 h-10 bg-black/40 border border-white/10 rounded-xl px-3.5 text-xs text-white focus:outline-none focus:border-indigo-500"
                />
                <button
                  type="submit"
                  disabled={sendingComment || (!commentText.trim() && !commentAttachment)}
                  className="h-10 px-4 rounded-xl bg-indigo-600 hover:bg-indigo-500 text-white text-xs font-bold inline-flex items-center gap-1.5 disabled:opacity-50"
                >
                  {sendingComment ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Send className="h-3.5 w-3.5" />}
                  <span>Enviar</span>
                </button>
              </div>
            </form>
          </div>
        </div>,
        document.body
      )}

      {/* MODAL 3: LIGHTBOX DE CAPTURA */}
      {mounted && lightboxImage && createPortal(
        <div
          onClick={() => setLightboxImage(null)}
          className="fixed inset-0 z-[999999] bg-black/95 backdrop-blur-md flex items-center justify-center p-4"
        >
          <button
            onClick={() => setLightboxImage(null)}
            className="fixed top-4 right-4 h-10 w-10 rounded-full bg-white/10 hover:bg-white/20 text-white flex items-center justify-center"
          >
            <X className="h-5 w-5" />
          </button>
          <img
            src={lightboxImage.dataUrl}
            alt={lightboxImage.name}
            onClick={(e) => e.stopPropagation()}
            className="max-w-[95vw] max-h-[90vh] object-contain rounded-xl border border-white/20 shadow-2xl"
          />
        </div>,
        document.body
      )}
    </div>
  )
}
