import {
  AutoAwesomeRounded,
  ContentCopyRounded,
  NetworkCheckRounded,
  SpeedRounded,
} from '@mui/icons-material'
import {
  Box,
  Divider,
  ListItemIcon,
  ListItemText,
  Menu,
  MenuItem,
  Typography,
} from '@mui/material'
import { writeText } from '@tauri-apps/plugin-clipboard-manager'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'

import { showNotice } from '@/services/notice-service'

import { NodeAiDialog } from './node-ai-dialog'

interface ProxyNodeMenuProps {
  anchorPosition: { top: number; left: number } | null
  nodeName: string
  bandwidthLoading: boolean
  onClose: () => void
  onTestDelay: () => void
  onTestBandwidth: () => void
}

export const ProxyNodeMenu = ({
  anchorPosition,
  nodeName,
  bandwidthLoading,
  onClose,
  onTestDelay,
  onTestBandwidth,
}: ProxyNodeMenuProps) => {
  const { t } = useTranslation()
  const [aiDialogOpen, setAiDialogOpen] = useState(false)

  const handleCopyName = async () => {
    onClose()
    try {
      await writeText(nodeName)
      showNotice.success('proxies.feedback.notifications.copiedName', {
        name: nodeName,
      })
    } catch (err) {
      showNotice.error(err)
    }
  }

  return (
    <>
      <Menu
        open={anchorPosition !== null}
        onClose={onClose}
        anchorReference="anchorPosition"
        anchorPosition={anchorPosition ?? undefined}
        onClick={(e) => e.stopPropagation()}
      >
        <Box sx={{ px: 1.5, py: 0.5, maxWidth: 240, pointerEvents: 'none' }}>
          <Typography
            variant="caption"
            noWrap
            sx={{ display: 'block', fontWeight: 600, color: 'var(--cv-label-2)' }}
          >
            {nodeName}
          </Typography>
        </Box>
        <Divider />
        <MenuItem
          onClick={() => {
            onClose()
            onTestDelay()
          }}
        >
          <ListItemIcon sx={{ minWidth: 28 }}>
            <NetworkCheckRounded fontSize="small" />
          </ListItemIcon>
          <ListItemText primary={t('proxies.page.contextMenu.testDelay')} />
        </MenuItem>
        <MenuItem
          disabled={bandwidthLoading}
          onClick={() => {
            onClose()
            onTestBandwidth()
          }}
        >
          <ListItemIcon sx={{ minWidth: 28 }}>
            <SpeedRounded fontSize="small" />
          </ListItemIcon>
          <ListItemText
            primary={
              bandwidthLoading
                ? t('proxies.page.contextMenu.testingBandwidth')
                : t('proxies.page.contextMenu.testBandwidth')
            }
          />
        </MenuItem>
        <MenuItem
          onClick={() => {
            onClose()
            setAiDialogOpen(true)
          }}
        >
          <ListItemIcon sx={{ minWidth: 28 }}>
            <AutoAwesomeRounded fontSize="small" />
          </ListItemIcon>
          <ListItemText primary={t('proxies.page.contextMenu.testAiUnlock')} />
        </MenuItem>
        <Divider />
        <MenuItem onClick={() => void handleCopyName()}>
          <ListItemIcon sx={{ minWidth: 28 }}>
            <ContentCopyRounded fontSize="small" />
          </ListItemIcon>
          <ListItemText primary={t('proxies.page.contextMenu.copyName')} />
        </MenuItem>
      </Menu>
      {aiDialogOpen && (
        <NodeAiDialog
          open={aiDialogOpen}
          nodeName={nodeName}
          onClose={() => setAiDialogOpen(false)}
        />
      )}
    </>
  )
}
