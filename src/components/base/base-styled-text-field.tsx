import { TextField, type TextFieldProps, styled } from '@mui/material'
import { useTranslation } from 'react-i18next'

export const BaseStyledTextField = styled((props: TextFieldProps) => {
  const { t } = useTranslation()

  return (
    <TextField
      autoComplete="new-password"
      hiddenLabel
      fullWidth
      size="small"
      variant="outlined"
      spellCheck="false"
      placeholder={t('shared.placeholders.filter')}
      sx={{ input: { py: 0.65, px: 1.25 } }}
      {...props}
    />
  )
})(({ theme }) => ({
  '& .MuiInputBase-root': {
    background:
      theme.palette.mode === 'light'
        ? 'rgba(255, 255, 255, 0.72)'
        : 'rgba(42, 42, 46, 0.56)',
    backdropFilter: 'blur(12px) saturate(1.4)',
    WebkitBackdropFilter: 'blur(12px) saturate(1.4)',
  },
}))
