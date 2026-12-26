package com.eightitcafe.printagent.gateway

import java.math.BigDecimal
import java.math.RoundingMode
import kotlin.math.max
import kotlin.math.roundToLong

/**
 * Authoritative Paise-Exact Financial Parity Engine for the Android POS Gateway.
 * Uses integer minor units (paise = INR * 100) and BigDecimal HALF_UP rounding.
 * Never uses floating-point arithmetic for monetary calculations.
 */
data class ParityLineRequest(
    val unitPricePaise: Long,
    val quantity: Int,
    val gstRateBps: Int, // e.g., 500 = 5.00%
    val isInclusive: Boolean = false
)

data class ParityCalculationResult(
    val grossPaise: Long,
    val taxablePaise: Long,
    val cgstPaise: Long,
    val sgstPaise: Long,
    val igstPaise: Long,
    val roundingPaise: Long,
    val grandTotalPaise: Long
)

object FinancialParityEngine {
    private val BPS_DIVISOR = BigDecimal(10000)
    private val HUNDRED = BigDecimal(100)

    fun calculateInvoiceTotals(
        lines: List<ParityLineRequest>,
        discountPaise: Long = 0L,
        isInterstate: Boolean = false
    ): ParityCalculationResult {
        var grossPaise = 0L
        val lineGrosses = LongArray(lines.size)
        for (i in lines.indices) {
            val lg = lines[i].unitPricePaise * lines[i].quantity.toLong()
            lineGrosses[i] = lg
            grossPaise += lg
        }

        var taxablePaise = 0L
        var cgstPaise = 0L
        var sgstPaise = 0L
        var igstPaise = 0L

        for (i in lines.indices) {
            val line = lines[i]
            val lineGross = lineGrosses[i]
            val allocDisc = if (grossPaise > 0L && discountPaise > 0L) {
                BigDecimal(discountPaise)
                    .multiply(BigDecimal(lineGross))
                    .divide(BigDecimal(grossPaise), 0, RoundingMode.HALF_UP)
                    .toLong()
            } else 0L

            val netLine = max(0L, lineGross - allocDisc)
            val lineTaxable: Long
            val lineTax: Long
            if (line.isInclusive) {
                lineTaxable = BigDecimal(netLine)
                    .multiply(BPS_DIVISOR)
                    .divide(BigDecimal(10000 + line.gstRateBps), 0, RoundingMode.HALF_UP)
                    .toLong()
                lineTax = netLine - lineTaxable
            } else {
                lineTaxable = netLine
                lineTax = BigDecimal(netLine)
                    .multiply(BigDecimal(line.gstRateBps))
                    .divide(BPS_DIVISOR, 0, RoundingMode.HALF_UP)
                    .toLong()
            }

            taxablePaise += lineTaxable
            if (isInterstate) {
                igstPaise += lineTax
            } else {
                val half = lineTax / 2L
                cgstPaise += half
                sgstPaise += (lineTax - half)
            }
        }

        val exactTotal = taxablePaise + cgstPaise + sgstPaise + igstPaise
        val roundedTotal = BigDecimal(exactTotal)
            .divide(HUNDRED, 0, RoundingMode.HALF_UP)
            .multiply(HUNDRED)
            .toLong()
        val roundingPaise = roundedTotal - exactTotal

        return ParityCalculationResult(
            grossPaise = grossPaise,
            taxablePaise = taxablePaise,
            cgstPaise = cgstPaise,
            sgstPaise = sgstPaise,
            igstPaise = igstPaise,
            roundingPaise = roundingPaise,
            grandTotalPaise = roundedTotal
        )
    }

    fun validateSplitTenders(grandTotalPaise: Long, tenderAmountsPaise: List<Long>): Boolean {
        if (tenderAmountsPaise.isEmpty() || tenderAmountsPaise.any { it <= 0L }) return false
        return tenderAmountsPaise.sum() == grandTotalPaise
    }

    fun calculateCashDrawerVariance(
        openingFloatPaise: Long,
        cashSalesPaise: Long,
        cashRefundsPaise: Long,
        cashOutflowsPaise: Long,
        actualCountedPaise: Long
    ): Pair<Long, Long> {
        val expected = openingFloatPaise + cashSalesPaise - cashRefundsPaise - cashOutflowsPaise
        val variance = actualCountedPaise - expected
        return expected to variance
    }
}
