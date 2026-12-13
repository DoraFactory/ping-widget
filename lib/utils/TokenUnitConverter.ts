import { Coin, CoinMetadata } from "./type";
import BigNumber from 'bignumber.js';

export class TokenUnitConverter {
    metadata: Record<string, CoinMetadata>
    constructor(metas?: Record<string, CoinMetadata> ) {
        this.metadata = metas? metas: {}
    }
    addMetadata(denom: string, meta: CoinMetadata) {
        this.metadata[denom] = meta
    }
    baseToDisplay(token: Coin, decimal = 6) {
        const meta = this.metadata[token.denom]
        if(!meta) return token
        const unit = meta.denom_units.find(unit => unit.denom === meta.display)
        if(!unit) return token
        const amount = BigNumber(token.amount).div(BigNumber(10).pow(unit.exponent))
        return {
            amount: amount.toFixed(decimal),
            denom: unit.denom.toUpperCase()
        }
    }
    baseToUnit(token: Coin, unitName: string, decimal?: number) {
        const meta = this.metadata[token.denom]
        if(!meta) return token
        const unit = meta.denom_units.find(unit => unit.denom === unitName)
        if(!unit) return token
        const amount = BigNumber(token.amount).div(BigNumber(10).pow(unit.exponent))
        return {
            amount: amount.toFixed(decimal ?? unit.exponent).replace(/(\.\d*?)0+$/, "$1").replace(/\.$/, ""),
            denom: unit.denom
        }
    }
    // Transaction messages require an exact positive integer in the selected base denom.
    transactionCoin(baseDenom: string, display: Coin): Coin | undefined {
        if (!baseDenom || !display.denom || typeof display.amount !== 'string'
            || !/^(?:\d+(?:\.\d*)?|\.\d+)$/.test(display.amount)) return;
        const unit = this.metadata[baseDenom]?.denom_units.find(u => u.denom === display.denom);
        if (!unit && display.denom !== baseDenom) return;
        const exponent = unit ? Number(unit.exponent) : 0;
        if (!Number.isInteger(exponent) || exponent < 0 || exponent > 255) return;
        const amount = new BigNumber(display.amount).shiftedBy(exponent);
        if (!amount.isFinite() || !amount.isInteger() || !amount.gt(0)) return;
        return { amount: amount.toFixed(0), denom: baseDenom };
    }
    displayToBase(baseDenom: string, display: Coin) {
        const meta = this.metadata[baseDenom]
        if(!meta) return display
        const unit = meta.denom_units.find(unit => unit.denom === display.denom)
        if(!unit) return display
        const amount = BigNumber(display.amount).times(BigNumber(10).pow(unit.exponent))
        return {
            amount: amount.toFixed(),
            denom: baseDenom
        }
    }
}
