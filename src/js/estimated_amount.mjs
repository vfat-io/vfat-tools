const estimatedAmountFormat = new Intl.NumberFormat('en-US', {
  useGrouping: false,
  maximumSignificantDigits: 8
})

export function formatEstimatedAmount (value, maxDecimals) {
  if (!Number.isFinite(value) || value < 0) return ''

  const estimate = estimatedAmountFormat.format(value)
  const fractionalDigits = estimate.split('.')[1]
  if (!fractionalDigits || fractionalDigits.length <= maxDecimals) return estimate

  // Round from the original value when the token allows fewer decimal places.
  const fixed = value.toFixed(maxDecimals)
  return fixed.includes('.') ? fixed.replace(/\.?0+$/, '') : fixed
}
