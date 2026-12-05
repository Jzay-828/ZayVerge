import { LiquidSegmented } from '@/components/base'

interface Props {
  value?: string
  onChange?: (value: string) => void
}

const STACK_OPTIONS = [
  { value: 'system', label: 'System' },
  { value: 'gvisor', label: 'gVisor' },
  { value: 'mixed', label: 'Mixed' },
  { value: 'mips', label: 'Mips' },
]

export const StackModeSwitch = (props: Props) => {
  const { value, onChange } = props

  return (
    <LiquidSegmented
      size="sm"
      options={STACK_OPTIONS}
      value={value?.toLowerCase() ?? 'system'}
      onChange={(next) => onChange?.(next)}
      style={{ marginBlock: '4px' }}
    />
  )
}
