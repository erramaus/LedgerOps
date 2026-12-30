import { applyMapping, detectCsvDelimiter, MAX_CSV_ROWS, parseCsv, type CsvMapping } from './statementCsv.js'
import { isValidIsoDate, parseMoneyToCents, signedCents } from './reconciliation.js'

export const MAX_STATEMENT_BYTES = 64000

export type StatementImportInput = {
  csv: string
  fileName: string
  periodStart: string
  periodEnd: string
  currency: string
  openingBalance: string
  closingBalance: string
  mapping: CsvMapping
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function validateCsvSyntax(text: string) {
  const source = text.replace(/^\uFEFF/, '')
  const delimiter = detectCsvDelimiter(source)
  let quoted = false
  let start = true
  let closed = false
  for (let index = 0; index < source.length; index++) {
    const char = source[index]
    if (char === '\0') throw new Error('The CSV contains an invalid character.')
    if (quoted) {
      if (char === '"' && source[index + 1] === '"') index++
      else if (char === '"') { quoted = false; closed = true }
    } else if (char === delimiter || char === '\r' || char === '\n') {
      start = true; closed = false
    } else if (char === '"') {
      if (!start || closed) throw new Error('The CSV contains an unexpected quote.')
      quoted = true; start = false
    } else {
      if (closed && char !== ' ' && char !== '\t') throw new Error('The CSV contains text after a closing quote.')
      start = false
    }
  }
  if (quoted) throw new Error('The CSV has an unclosed quote.')
}

export function validateStatementImport(value: unknown) {
  if (!isObject(value) || typeof value.csv !== 'string'
    || new TextEncoder().encode(value.csv).length > MAX_STATEMENT_BYTES || !value.csv
    || typeof value.fileName !== 'string' || value.fileName.length < 1 || value.fileName.length > 255
    || /[\u0000-\u001f\u007f/\\]/.test(value.fileName)
    || !isValidIsoDate(value.periodStart) || !isValidIsoDate(value.periodEnd) || value.periodStart > value.periodEnd
    || typeof value.currency !== 'string' || !/^[A-Z]{3}$/.test(value.currency)
    || typeof value.openingBalance !== 'string' || typeof value.closingBalance !== 'string'
    || !isObject(value.mapping)) throw new Error('Statement details are invalid.')

  validateCsvSyntax(value.csv)
  const rows = parseCsv(value.csv)
  if (rows.length === 0 || rows.length > MAX_CSV_ROWS + 1
    || rows.some((row) => row.length > 100 || row.some((cell) => cell.length > 1024))) {
    throw new Error('The CSV is empty or exceeds the supported row, column, or field limits.')
  }
  const mapping = value.mapping
  const index = (column: unknown): column is number =>
    typeof column === 'number' && Number.isSafeInteger(column) && column >= 0 && column < rows[0].length
  const optionalIndex = (column: unknown): column is number | undefined => column === undefined || index(column)
  if (typeof mapping.hasHeader !== 'boolean' || !index(mapping.date) || !index(mapping.description)
    || !optionalIndex(mapping.amount) || !optionalIndex(mapping.debit) || !optionalIndex(mapping.credit)
    || (mapping.amount === undefined ? mapping.debit === undefined && mapping.credit === undefined
      : mapping.debit !== undefined || mapping.credit !== undefined)
    || (mapping.debitMeans !== 'increase' && mapping.debitMeans !== 'decrease')
    || (mapping.positiveMeans !== 'increase' && mapping.positiveMeans !== 'decrease')
    || (mapping.dateFormat !== 'auto' && mapping.dateFormat !== 'MDY' && mapping.dateFormat !== 'DMY')) {
    throw new Error('Choose valid CSV columns and amount conventions.')
  }
  const columns = [mapping.date, mapping.description, mapping.amount, mapping.debit, mapping.credit].filter((column) => column !== undefined)
  if (new Set(columns).size !== columns.length) throw new Error('Each mapped field must use a different column.')
  if (rows.length - (mapping.hasHeader ? 1 : 0) > MAX_CSV_ROWS) throw new Error(`The file has more than ${MAX_CSV_ROWS} transactions.`)
  const checkedMapping: CsvMapping = {
    hasHeader: mapping.hasHeader, date: mapping.date, description: mapping.description,
    amount: mapping.amount, debit: mapping.debit, credit: mapping.credit,
    debitMeans: mapping.debitMeans, positiveMeans: mapping.positiveMeans, dateFormat: mapping.dateFormat,
  }
  const result = applyMapping(rows, checkedMapping, { start: value.periodStart, end: value.periodEnd })
  if (result.errors.length || result.warnings.length) {
    throw new Error(result.errors[0]?.message ?? result.warnings[0].message)
  }
  if (result.lines.some((line) => !line.description)) throw new Error('Each transaction needs a description.')
  const opening = value.openingBalance.trim() ? parseMoneyToCents(value.openingBalance) : null
  const closing = value.closingBalance.trim() ? parseMoneyToCents(value.closingBalance) : null
  if ((value.openingBalance.trim() && opening === null) || (value.closingBalance.trim() && closing === null)) {
    throw new Error('Opening and closing balances must be valid amounts.')
  }
  let net = 0
  for (const line of result.lines) {
    net += signedCents(line)
    if (!Number.isSafeInteger(net)) throw new Error('The statement total exceeds the supported amount.')
  }
  if (opening !== null && closing !== null
    && (!Number.isSafeInteger(opening + net) || opening + net !== closing)) {
    throw new Error('Opening balance plus statement activity does not equal the closing balance.')
  }
  return {
    fileName: value.fileName, csv: value.csv, periodStart: value.periodStart, periodEnd: value.periodEnd,
    currency: value.currency, opening, closing, mapping: checkedMapping, lines: result.lines,
    balancesVerified: opening !== null && closing !== null,
  }
}
