"use server"

import { prisma } from "@/lib/prisma"
import { revalidatePath } from "next/cache"
import { notifyPaymentReceived, notifyBatchPayments } from "@/lib/telegram"
import { getSession, getCurrentUserSummary } from "@/lib/session"
import { getDaysDiffFromColombiaToday } from "@/lib/dates"
import { archivePromissoryNoteToTelegram } from "@/lib/promissoryArchive"

export async function payInstallment(installmentId: string, lateFeeInCents: number = 0, amountPaidInCents?: number) {
  try {
    const installment = await prisma.installment.findUnique({
      where: { id: installmentId },
      include: { loan: true }
    })

    if (!installment) {
      return { error: "Cuota no encontrada" }
    }
    
    if (installment.loan.status === "REFINANCED") {
      return { error: "No se pueden recibir pagos en préstamos refinanciados." }
    }

    if (installment.status === "PAID") {
      return { error: "Esta cuota ya está pagada" }
    }

    const currentAmountPaid = installment.amountPaid
    const expectedAmount = installment.expectedAmount

    // If amountPaidInCents is not provided, assume they pay the remaining balance
    const paymentAmount = amountPaidInCents !== undefined ? amountPaidInCents : (expectedAmount - currentAmountPaid)

    if (paymentAmount <= 0) {
      return { error: "El monto a pagar debe ser mayor a 0" }
    }

    const newAmountPaid = currentAmountPaid + paymentAmount
    const newStatus = newAmountPaid >= expectedAmount ? "PAID" : "PARTIAL"

    // Usar una transacción para actualizar la cuota y crear el registro de pago
    await prisma.$transaction(async (tx) => {
      // 1. Actualizar la cuota a pagada o parcial
      await tx.installment.update({
        where: { id: installmentId },
        data: {
          status: newStatus,
          amountPaid: newAmountPaid >= expectedAmount ? expectedAmount : newAmountPaid,
          lateFee: installment.lateFee + lateFeeInCents, // Acumula la mora
          updatedAt: new Date()
        }
      })

      // 2. Crear el registro del Payment
      await tx.payment.create({
        data: {
          loanId: installment.loanId,
          installmentId: installment.id,
          amountPaid: paymentAmount,
          paymentDate: new Date(),
          isPartial: newStatus === "PARTIAL",
          lateFeeApplied: lateFeeInCents
        }
      })

      // 3. Revisar si todas las cuotas del préstamo están pagadas
      const pendingInstallments = await tx.installment.count({
        where: {
          loanId: installment.loanId,
          status: { not: "PAID" }
        }
      })

      // Si no quedan cuotas pendientes, marcar el préstamo como PAGADO
      if (pendingInstallments === 0) {
        await tx.loan.update({
          where: { id: installment.loanId },
          data: { status: "PAID" }
        })
        await generateSecretaryCommissionExpense(tx, installment.loanId)
      }
    })

    // Notificación Telegram
    try {
      const operator = await getCurrentUserSummary()
      const loanInfo = await prisma.loan.findUnique({
        where: { id: installment.loanId },
        include: {
          client: true,
          installments: true
        }
      })
      if (loanInfo) {
        const totalInst = loanInfo.installments.length
        const remainingBalance = loanInfo.installments
          .filter(i => i.status !== "PAID")
          .reduce((sum, i) => sum + (i.expectedAmount - i.amountPaid), 0)
        
        await notifyPaymentReceived({
          loanId: loanInfo.id,
          clientName: `${loanInfo.client.firstName} ${loanInfo.client.lastName}`,
          installmentNumber: installment.installmentNumber,
          totalInstallments: totalInst,
          amountPaid: paymentAmount,
          lateFee: lateFeeInCents,
          remainingLoanBalance: remainingBalance,
          isFullyPaid: remainingBalance === 0,
          performedBy: operator.label
        }).catch(err => console.error("Telegram payment notification error:", err))

        // Si el préstamo se finalizó correctamente, archivar su pagaré en Telegram y liberar almacenamiento en BD
        if (loanInfo.status === "PAID" || remainingBalance === 0) {
          await archivePromissoryNoteToTelegram(
            loanInfo.id,
            "Préstamo finalizado correctamente (última cuota pagada)"
          ).catch(err => console.error("Telegram archive promissory note error:", err))
        }
      }
    } catch (telErr) {
      console.error("Telegram notification error in payInstallment:", telErr)
    }

    revalidatePath(`/prestamos/${installment.loanId}`)
    revalidatePath(`/prestamos`)
    revalidatePath("/", "layout")
    
    return { success: true }
  } catch (error) {
    console.error("Error paying installment:", error)
    return { error: "Error al registrar el pago" }
  }
}

export async function generateSecretaryCommissionExpense(tx: any, loanId: string) {
  const loan = await tx.loan.findUnique({
    where: { id: loanId },
    include: {
      client: true,
      installments: {
        where: { status: "PAID" }
      }
    }
  })

  if (!loan || loan.secretaryCommission <= 0) return

  // Prevent double payment
  const existingExpense = await tx.expense.findFirst({
    where: { description: { contains: `Comisión de Secretaria - Préstamo ${loan.id}` } }
  })
  if (existingExpense) return

  let commissionAmount = 0

  if (loan.secretaryCommissionType === "FIXED_AMOUNT") {
    commissionAmount = loan.secretaryCommission
  } else if (loan.secretaryCommissionType === "PERCENTAGE_PRINCIPAL") {
    commissionAmount = Math.round(loan.principalAmount * (loan.secretaryCommission / 100))
  } else {
    // PERCENTAGE_INTEREST
    const totalInterestCollected = loan.installments.reduce((sum: number, inst: any) => sum + inst.interestPart + (inst.lateFee || 0), 0)
    commissionAmount = Math.round(totalInterestCollected * (loan.secretaryCommission / 100))
  }

  if (commissionAmount > 0) {
    await tx.expense.create({
      data: {
        description: `Comisión de Secretaria - Préstamo ${loan.id} (${loan.client.firstName} ${loan.client.lastName})`,
        amount: commissionAmount,
        category: "SALARY",
        date: new Date()
      }
    })
  }
}

export async function processBatchInstallments(loanIds: string[]) {
  try {
    const results = []
    
    // We process each sequentially to avoid transaction deadlocks
    for (const loanId of loanIds) {
      // Find the first pending installment for this loan
      const installment = await prisma.installment.findFirst({
        where: { 
          loanId: loanId,
          status: "PENDING"
        },
        orderBy: { installmentNumber: 'asc' },
        include: { 
          loan: { 
            include: { 
              client: true,
              investors: { include: { investor: true } } 
            } 
          } 
        }
      })

      if (!installment) {
        results.push({ loanId, success: false, error: "No hay cuotas pendientes" })
        continue
      }

      let referredByInvestorName = null
      if (installment.loan.referredByInvestorId) {
        const refInv = await prisma.investor.findUnique({ where: { id: installment.loan.referredByInvestorId } })
        if (refInv) referredByInvestorName = refInv.name
      }

      const diffDays = getDaysDiffFromColombiaToday(installment.dueDate)
      const daysLate = diffDays < 0 ? Math.abs(diffDays) : 0
      const autoLateFeeCents = daysLate > 0 && installment.loan.autoLateFee !== false ? daysLate * 2000 * 100 : 0
      const effectiveLateFee = Math.max(installment.lateFee || 0, autoLateFeeCents)

      const payResult = await payInstallment(installment.id, effectiveLateFee)
      
      if (payResult.error) {
        results.push({ loanId, success: false, error: payResult.error })
      } else {
        const totalInterest = installment.interestPart + effectiveLateFee
        
        let secCommAmount = 0
        if (installment.loan.secretaryCommissionType === "FIXED_AMOUNT") {
          secCommAmount = Math.round(installment.loan.secretaryCommission / installment.loan.numberOfInstallments)
        } else if (installment.loan.secretaryCommissionType === "PERCENTAGE_PRINCIPAL") {
          secCommAmount = Math.round((installment.loan.principalAmount * (installment.loan.secretaryCommission / 100)) / installment.loan.numberOfInstallments)
        } else {
          secCommAmount = Math.round(totalInterest * (installment.loan.secretaryCommission / 100))
        }

        let jyjPlatformFee = 0
        const compComm = installment.loan.companyCommission || 0
        const compCommType = installment.loan.companyCommissionType || "PERCENTAGE_INTEREST"

        if (compCommType === "FIXED_AMOUNT") {
          jyjPlatformFee = Math.round(compComm / (installment.loan.numberOfInstallments || 1))
        } else if (compCommType === "PERCENTAGE_PRINCIPAL") {
          jyjPlatformFee = Math.round((installment.loan.principalAmount * (compComm / 100)) / (installment.loan.numberOfInstallments || 1))
        } else {
          // PERCENTAGE_INTEREST
          jyjPlatformFee = Math.round(totalInterest * (compComm / 100))
        }

        const referralFee = referredByInvestorName ? Math.round(totalInterest * 0.03) : 0
        const remainingInterest = Math.max(0, totalInterest - secCommAmount - jyjPlatformFee - referralFee)

        const totalInvPct = (installment.loan.investors || []).reduce((sum: number, inv: any) => sum + inv.participationPercentage, 0)
        const jyjSelfFundingPct = Math.max(0, 100 - totalInvPct)
        
        const investorsBreakdown = (installment.loan.investors || []).map((inv: any) => {
          const cap = Math.round(installment.principalPart * (inv.participationPercentage / 100))
          const int = Math.round(remainingInterest * (inv.participationPercentage / 100))
          return {
            name: inv.investor?.name || "Inversionista",
            percentage: inv.participationPercentage,
            capitalPayout: cap,
            interestPayout: int,
            investorPayout: cap + int
          }
        })

        const jyjSelfCapital = Math.round(installment.principalPart * (jyjSelfFundingPct / 100))
        const jyjSelfInterest = Math.round(remainingInterest * (jyjSelfFundingPct / 100))
        const totalJyJProfit = jyjPlatformFee + jyjSelfInterest

        results.push({ 
          loanId, 
          success: true, 
          clientName: `${installment.loan.client.firstName} ${installment.loan.client.lastName}`,
          clientPhone: installment.loan.client.phone,
          idDocument: installment.loan.client.idDocument,
          amountPaid: installment.expectedAmount + effectiveLateFee,
          installmentNumber: installment.installmentNumber,
          
          // Breakdown Info
          principalAmount: installment.loan.principalAmount,
          numberOfInstallments: installment.loan.numberOfInstallments,
          secretaryCommissionType: installment.loan.secretaryCommissionType,
          secretaryCommission: installment.loan.secretaryCommission,
          secretaryCommissionAmount: secCommAmount,
          jyjPlatformFee,
          referralFee,
          principalPart: installment.principalPart,
          interestPart: installment.interestPart,
          lateFee: effectiveLateFee,
          totalInterest,
          remainingInterest,
          investorsBreakdown,
          jyjSelfCapital,
          jyjSelfInterest,
          jyjSelfFundingPct,
          jyjProfit: totalJyJProfit,
          investors: installment.loan.investors || [],
          referredByInvestor: referredByInvestorName ? { name: referredByInvestorName } : null
        })
      }
    }

    // Notificación Telegram para recaudo masivo
    try {
      const operator = await getCurrentUserSummary()
      const successful = results.filter(r => r.success)
      if (successful.length > 0) {
        const totalAmount = successful.reduce((sum, r) => sum + (r.amountPaid || 0), 0)
        const clientNames = successful.map(r => r.clientName).filter(Boolean) as string[]
        await notifyBatchPayments({
          processedCount: successful.length,
          totalAmount,
          clients: clientNames,
          performedBy: operator.label
        }).catch(err => console.error("Telegram batch payment notification error:", err))
      }
    } catch (telErr) {
      console.error("Telegram notification error in processBatchInstallments:", telErr)
    }

    revalidatePath(`/prestamos`)
    revalidatePath("/", "layout")
    
    return { success: true, results }
  } catch (error) {
    console.error("Error processing batch installments:", error)
    return { error: "Error interno procesando los cobros en lote" }
  }
}

export async function getBatchInstallmentsInfo(loanIds: string[]) {
  try {
    const results = []
    
    for (const loanId of loanIds) {
      const installment = await prisma.installment.findFirst({
        where: { 
          loanId: loanId,
          status: "PENDING"
        },
        orderBy: { installmentNumber: 'asc' },
        include: { 
          loan: { 
            include: { 
              client: true,
              investors: { include: { investor: true } } 
            } 
          } 
        }
      })

      if (installment) {
        let referredByInvestorName = null
        if (installment.loan.referredByInvestorId) {
          const refInv = await prisma.investor.findUnique({ where: { id: installment.loan.referredByInvestorId } })
          if (refInv) referredByInvestorName = refInv.name
        }

        const diffDays = getDaysDiffFromColombiaToday(installment.dueDate)
        const daysLate = diffDays < 0 ? Math.abs(diffDays) : 0
        const autoLateFeeCents = daysLate > 0 && installment.loan.autoLateFee !== false ? daysLate * 2000 * 100 : 0
        const effectiveLateFee = Math.max(installment.lateFee || 0, autoLateFeeCents)
        const totalInterest = installment.interestPart + effectiveLateFee
        
        let secCommAmount = 0
        if (installment.loan.secretaryCommissionType === "FIXED_AMOUNT") {
          secCommAmount = Math.round(installment.loan.secretaryCommission / installment.loan.numberOfInstallments)
        } else if (installment.loan.secretaryCommissionType === "PERCENTAGE_PRINCIPAL") {
          secCommAmount = Math.round((installment.loan.principalAmount * (installment.loan.secretaryCommission / 100)) / installment.loan.numberOfInstallments)
        } else {
          secCommAmount = Math.round(totalInterest * (installment.loan.secretaryCommission / 100))
        }

        let jyjPlatformFee = 0
        if (installment.loan.companyCommissionType === "FIXED_AMOUNT") {
          jyjPlatformFee = Math.round(installment.loan.companyCommission / installment.loan.numberOfInstallments)
        } else if (installment.loan.companyCommissionType === "PERCENTAGE_PRINCIPAL") {
          jyjPlatformFee = Math.round((installment.loan.principalAmount * (installment.loan.companyCommission / 100)) / installment.loan.numberOfInstallments)
        } else {
          jyjPlatformFee = Math.round(totalInterest * ((installment.loan.companyCommission || 0) / 100))
        }
        const referralFee = referredByInvestorName ? Math.round(totalInterest * 0.03) : 0
        const remainingInterest = Math.max(0, totalInterest - secCommAmount - jyjPlatformFee - referralFee)

        const totalInvPct = (installment.loan.investors || []).reduce((sum: number, inv: any) => sum + inv.participationPercentage, 0)
        const jyjSelfFundingPct = Math.max(0, 100 - totalInvPct)
        
        const investorsBreakdown = (installment.loan.investors || []).map((inv: any) => {
          const cap = Math.round(installment.principalPart * (inv.participationPercentage / 100))
          const int = Math.round(remainingInterest * (inv.participationPercentage / 100))
          return {
            name: inv.investor?.name || "Inversionista",
            percentage: inv.participationPercentage,
            capitalPayout: cap,
            interestPayout: int,
            investorPayout: cap + int
          }
        })

        const jyjSelfCapital = Math.round(installment.principalPart * (jyjSelfFundingPct / 100))
        const jyjSelfInterest = Math.round(remainingInterest * (jyjSelfFundingPct / 100))
        const totalJyJProfit = jyjPlatformFee + jyjSelfInterest

        results.push({ 
          loanId, 
          success: true, 
          clientName: `${installment.loan.client.firstName} ${installment.loan.client.lastName}`,
          clientPhone: installment.loan.client.phone,
          idDocument: installment.loan.client.idDocument,
          amountPaid: installment.expectedAmount + effectiveLateFee,
          installmentNumber: installment.installmentNumber,
          
          // Breakdown Info
          principalAmount: installment.loan.principalAmount,
          numberOfInstallments: installment.loan.numberOfInstallments,
          secretaryCommissionType: installment.loan.secretaryCommissionType,
          secretaryCommission: installment.loan.secretaryCommission,
          secretaryCommissionAmount: secCommAmount,
          jyjPlatformFee,
          referralFee,
          principalPart: installment.principalPart,
          interestPart: installment.interestPart,
          lateFee: effectiveLateFee,
          totalInterest,
          remainingInterest,
          investorsBreakdown,
          jyjSelfCapital,
          jyjSelfInterest,
          jyjSelfFundingPct,
          jyjProfit: totalJyJProfit,
          investors: installment.loan.investors || [],
          referredByInvestor: referredByInvestorName ? { name: referredByInvestorName } : null
        })
      }
    }
    
    return { success: true, results }
  } catch (error) {
    console.error("Error fetching batch info:", error)
    return { error: "Error interno obteniendo información de cuotas" }
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// PAGO TOTAL ANTICIPADO
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Calcula cuánto debe pagar el cliente si quiere saldar el préstamo de una.
 * Cobra el TOTAL COMPLETO pactado: todas las cuotas pendientes a su valor original.
 */
export async function calculateEarlyPayoff(loanId: string) {
  try {
    const loan = await prisma.loan.findUnique({
      where: { id: loanId },
      include: {
        client: true,
        installments: { orderBy: { installmentNumber: "asc" } },
        investors: { include: { investor: true } }
      }
    })

    if (!loan) return { error: "Préstamo no encontrado" }
    if (loan.status === "PAID") return { error: "Este préstamo ya está completamente pagado" }
    if (loan.status === "DEFAULTED") return { error: "Este préstamo está en mora definitiva" }
    if (loan.status === "REFINANCED") return { error: "Este préstamo fue refinanciado" }

    const today = new Date()
    today.setHours(0, 0, 0, 0)

    const paidInstallments = loan.installments.filter(i => i.status === "PAID")
    const pendingInstallments = loan.installments.filter(i => i.status !== "PAID")

    if (pendingInstallments.length === 0) return { error: "No hay cuotas pendientes" }

    // ── Cobrar el TOTAL pactado: cada cuota a su valor original ──────────────
    // Para PARTIAL: solo el saldo restante (lo que falta de esa cuota)
    // Para PENDING: el monto completo
    let remainingCapital = 0
    let remainingInterest = 0
    let accumulatedLateFees = 0

    for (const inst of pendingInstallments) {
      const alreadyPaid = inst.amountPaid || 0
      // Saldo pendiente de esta cuota
      const pendingOnInst = Math.max(0, inst.expectedAmount - alreadyPaid)
      // Desglose: primero va a interés, luego a capital
      const interestPending = Math.max(0, inst.interestPart - Math.min(alreadyPaid, inst.interestPart))
      const capitalPending = Math.max(0, pendingOnInst - interestPending)
      remainingCapital += capitalPending
      remainingInterest += interestPending
      accumulatedLateFees += inst.lateFee || 0
    }

    const totalEarlyPayoff = remainingCapital + remainingInterest + accumulatedLateFees

    return {
      success: true,
      data: {
        loanId: loan.id,
        clientName: `${loan.client.firstName} ${loan.client.lastName}`,
        remainingCapital,
        remainingInterest,
        accumulatedLateFees,
        totalEarlyPayoff,
        pendingCount: pendingInstallments.length,
        paidCount: paidInstallments.length,
        calculatedAt: today.toISOString()
      }
    }
  } catch (error: any) {
    console.error("Error calculating early payoff:", error)
    return { error: "Error al calcular el pago anticipado" }
  }
}

/**
 * Confirma y ejecuta el pago total anticipado.
 * Marca todas las cuotas pendientes como PAID con los valores reales cobrados
 * y cierra el préstamo.
 */
export async function confirmEarlyPayoff(loanId: string, totalAmountPaid: number) {
  try {
    const loan = await prisma.loan.findUnique({
      where: { id: loanId },
      include: {
        client: true,
        installments: { orderBy: { installmentNumber: "asc" } },
        investors: { include: { investor: true } }
      }
    })

    if (!loan) return { error: "Préstamo no encontrado" }
    if (loan.status === "PAID") return { error: "Este préstamo ya está pagado" }

    const pendingInstallments = loan.installments.filter(i => i.status !== "PAID")
    if (pendingInstallments.length === 0) return { error: "No hay cuotas pendientes" }

    await prisma.$transaction(async (tx) => {
      // Pagar cada cuota pendiente a su valor COMPLETO pactado
      for (const inst of pendingInstallments) {
        const alreadyPaid = inst.amountPaid || 0
        const toPay = Math.max(0, inst.expectedAmount - alreadyPaid)

        await tx.installment.update({
          where: { id: inst.id },
          data: {
            status: "PAID",
            amountPaid: inst.expectedAmount, // Pago completo pactado
            updatedAt: new Date()
          }
        })

        // Registrar el pago
        if (toPay > 0) {
          await tx.payment.create({
            data: {
              loanId: loanId,
              installmentId: inst.id,
              amountPaid: toPay,
              paymentDate: new Date(),
              isPartial: false,
              lateFeeApplied: inst.lateFee || 0
            }
          })
        }
      }

      // 2. Marcar el préstamo como PAGADO
      await tx.loan.update({
        where: { id: loanId },
        data: { status: "PAID" }
      })

      // 3. Generar gasto de comisión de secretaría
      await generateSecretaryCommissionExpense(tx, loanId)

      // 4. Registro de auditoría
      const session = await getSession()
      if (session?.userId) {
        await tx.auditLog.create({
          data: {
            userId: session.userId,
            action: "EARLY_PAYOFF",
            entityType: "Loan",
            entityId: loanId,
            details: JSON.stringify({
              totalAmountPaid,
              pendingInstallments: pendingInstallments.length,
              paidAt: new Date().toISOString()
            })
          }
        })
      }
    })

    // 5. Notificación Telegram
    try {
      const operator = await getCurrentUserSummary()
      await notifyPaymentReceived({
        loanId,
        clientName: `${loan.client.firstName} ${loan.client.lastName}`,
        installmentNumber: loan.installments.length,
        totalInstallments: loan.installments.length,
        amountPaid: totalAmountPaid,
        lateFee: 0,
        remainingLoanBalance: 0,
        isFullyPaid: true,
        performedBy: operator.label
      }).catch(console.error)

      // Archivar pagaré del préstamo finalizado en Telegram y liberar almacenamiento en BD
      await archivePromissoryNoteToTelegram(
        loanId,
        "Préstamo finalizado mediante Pago Total Anticipado"
      ).catch(console.error)
    } catch (_) {}

    revalidatePath(`/prestamos/${loanId}`)
    revalidatePath("/prestamos")
    revalidatePath("/", "layout")

    return { success: true }
  } catch (error: any) {
    console.error("Error confirming early payoff:", error)
    return { error: "Error al procesar el pago anticipado: " + error.message }
  }
}

