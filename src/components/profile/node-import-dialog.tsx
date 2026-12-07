import {
  AddCircleOutlineRounded,
  CreateNewFolderRounded,
} from '@mui/icons-material'
import {
  Alert,
  Box,
  Button,
  Chip,
  Divider,
  Stack,
  TextField,
  Typography,
} from '@mui/material'
import * as yaml from 'js-yaml'
import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { BaseDialog } from '@/components/base'
import {
  createProfile,
  readProfileFile,
  saveProfileFile,
} from '@/services/cmds'
import { mutate } from '@/services/mutate'
import { errorDetail, showNotice } from '@/services/notice-service'
import {
  buildStandaloneProfileYaml,
  mergeProxiesIntoSeqYaml,
  type ParsedProxyBatch,
} from '@/utils/uri-parser/batch'

interface NodeImportDialogProps {
  open: boolean
  batch: ParsedProxyBatch | null
  currentProfile?: IProfileItem | null
  onClose: () => void
  onImported: (mode: 'standalone' | 'append') => Promise<void>
}

export const NodeImportDialog = ({
  open,
  batch,
  currentProfile,
  onClose,
  onImported,
}: NodeImportDialogProps) => {
  const { t } = useTranslation()
  const [profileName, setProfileName] = useState('')
  const [submitting, setSubmitting] = useState<'standalone' | 'append' | null>(
    null,
  )

  const proxies = batch?.proxies ?? []
  const canAppend = Boolean(currentProfile?.uid && currentProfile.option?.proxies)

  useEffect(() => {
    if (!open || !batch) return
    if (batch.proxies.length === 1) {
      setProfileName(batch.proxies[0].name || 'Imported Node')
    } else {
      setProfileName(
        t('profiles.modals.nodeImport.defaultBatchName', {
          count: batch.proxies.length,
        }),
      )
    }
  }, [open, batch, t])

  const handleCreateStandalone = async () => {
    if (proxies.length === 0 || submitting) return
    setSubmitting('standalone')
    try {
      const name =
        profileName.trim() ||
        proxies[0]?.name ||
        t('profiles.modals.nodeImport.defaultBatchName', {
          count: proxies.length,
        })
      const yamlData = buildStandaloneProfileYaml(proxies)
      const item = {
        type: 'local',
        name,
        desc: t('profiles.modals.nodeImport.standaloneDesc', {
          count: proxies.length,
        }),
        url: '',
        option: {
          with_proxy: false,
          self_proxy: false,
        },
      } as IProfileItem

      await mutate(() => createProfile(item, yamlData), {
        id: 'create-profile-from-uri',
        errorNotice: false,
        revalidate: [['getProfiles']],
      })
      showNotice.success('profiles.modals.nodeImport.standaloneSuccess', {
        name,
        count: proxies.length,
      })
      onClose()
      await onImported('standalone')
    } catch (err) {
      showNotice.error(
        'profiles.modals.nodeImport.importFailed',
        errorDetail(err),
      )
    } finally {
      setSubmitting(null)
    }
  }

  const handleAppendCurrent = async () => {
    const proxiesUid = currentProfile?.option?.proxies
    const profileUid = currentProfile?.uid
    if (!proxiesUid || !profileUid || proxies.length === 0 || submitting) return

    setSubmitting('append')
    try {
      const existingSeqYaml = await readProfileFile(proxiesUid)
      const existingNames = new Set<string>()
      try {
        const mainYaml = await readProfileFile(profileUid)
        const doc = yaml.load(mainYaml) as { proxies?: unknown[] } | null
        if (doc && Array.isArray(doc.proxies)) {
          for (const item of doc.proxies) {
            if (
              item &&
              typeof item === 'object' &&
              typeof (item as { name?: unknown }).name === 'string'
            ) {
              existingNames.add((item as { name: string }).name)
            }
          }
        }
      } catch {
        // Best-effort name collision scan against base profile YAML
      }

      const { yamlText, addedNames } = mergeProxiesIntoSeqYaml(
        existingSeqYaml,
        proxies,
        existingNames,
      )

      const saved = await saveProfileFile(proxiesUid, yamlText)
      if (!saved) {
        throw new Error(t('profiles.modals.nodeImport.validationFailed'))
      }

      showNotice.success('profiles.modals.nodeImport.appendSuccess', {
        count: addedNames.length,
        profile: currentProfile.name || profileUid,
      })
      onClose()
      await onImported('append')
    } catch (err) {
      showNotice.error(
        'profiles.modals.nodeImport.importFailed',
        errorDetail(err),
      )
    } finally {
      setSubmitting(null)
    }
  }

  return (
    <BaseDialog
      open={open}
      title={t('profiles.modals.nodeImport.title')}
      contentSx={{ width: { xs: 380, sm: 500 }, userSelect: 'text' }}
      disableFooter
      onClose={() => {
        if (!submitting) onClose()
      }}
    >
      <Stack spacing={1.5}>
        <Typography variant="body2" color="text.secondary">
          {t('profiles.modals.nodeImport.summary', { count: proxies.length })}
        </Typography>

        {batch && batch.failedCount > 0 && (
          <Alert severity="warning">
            {t('profiles.modals.nodeImport.partialWarning', {
              count: batch.failedCount,
            })}
          </Alert>
        )}

        <Box
          sx={{
            maxHeight: 200,
            overflowY: 'auto',
            borderRadius: 1.5,
            border: '1px solid var(--divider-color)',
            p: 1,
          }}
        >
          <Stack spacing={0.75}>
            {proxies.map((proxy) => (
              <Box
                key={proxy.name}
                sx={{
                  display: 'flex',
                  alignItems: 'center',
                  gap: 1,
                  minWidth: 0,
                }}
              >
                <Chip
                  size="small"
                  label={String(proxy.type).toUpperCase()}
                  color="primary"
                  variant="outlined"
                  sx={{ height: 20, fontSize: 10, flexShrink: 0 }}
                />
                <Typography
                  variant="body2"
                  noWrap
                  sx={{ fontWeight: 500, flex: 1 }}
                  title={proxy.name}
                >
                  {proxy.name}
                </Typography>
                <Typography
                  variant="caption"
                  color="text.secondary"
                  noWrap
                  sx={{ fontVariantNumeric: 'tabular-nums', flexShrink: 0 }}
                >
                  {proxy.server}:{proxy.port}
                </Typography>
              </Box>
            ))}
          </Stack>
        </Box>

        <TextField
          size="small"
          fullWidth
          label={t('profiles.modals.nodeImport.profileNameLabel')}
          value={profileName}
          onChange={(e) => setProfileName(e.target.value)}
          disabled={Boolean(submitting)}
        />

        <Divider />

        <Stack spacing={1}>
          <Button
            variant="contained"
            fullWidth
            loading={submitting === 'standalone'}
            disabled={Boolean(submitting) || proxies.length === 0}
            startIcon={<CreateNewFolderRounded />}
            onClick={() => void handleCreateStandalone()}
          >
            {t('profiles.modals.nodeImport.createStandalone')}
          </Button>
          <Button
            variant="outlined"
            fullWidth
            loading={submitting === 'append'}
            disabled={!canAppend || Boolean(submitting) || proxies.length === 0}
            startIcon={<AddCircleOutlineRounded />}
            onClick={() => void handleAppendCurrent()}
          >
            {canAppend
              ? t('profiles.modals.nodeImport.appendToCurrent', {
                  profile: currentProfile?.name || '',
                })
              : t('profiles.modals.nodeImport.appendUnavailable')}
          </Button>
          <Typography variant="caption" color="text.secondary">
            {t('profiles.modals.nodeImport.appendHint')}
          </Typography>
        </Stack>
      </Stack>
    </BaseDialog>
  )
}
