import { LiquidSegmented } from '@/components/base'

interface Props {
  value?: string
  onChange?: (value: string) => void
}

const DNS_OPTIONS = [
  { value: '', label: 'Auto' },
  { value: 'disabled', label: 'Disabled' },
  { value: 'native', label: 'Native' },
  { value: 'hijack', label: 'Hijack' },
]

export const DnsModeSwitch = (props: Props) => {
  const { value, onChange } = props

  return (
    <LiquidSegmented
      size="sm"
      options={DNS_OPTIONS}
      value={value ?? ''}
      onChange={(next) => onChange?.(next)}
      style={{ marginBlock: '4px' }}
    />
  )
}
