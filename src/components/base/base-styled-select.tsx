import { Select, SelectProps, styled } from '@mui/material'

export const BaseStyledSelect = styled((props: SelectProps<string>) => {
  return (
    <Select
      size="small"
      autoComplete="new-password"
      sx={{
        width: 120,
        height: 33.375,
        mr: 1,
        '[role="button"]': { py: 0.65 },
      }}
      {...props}
    />
  )
})(({ theme }) => ({
  background:
    theme.palette.mode === 'light'
      ? 'rgba(255, 255, 255, 0.72)'
      : 'rgba(42, 42, 46, 0.56)',
  backdropFilter: 'blur(12px) saturate(1.4)',
  WebkitBackdropFilter: 'blur(12px) saturate(1.4)',
}))
