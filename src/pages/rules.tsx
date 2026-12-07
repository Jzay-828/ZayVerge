import {
  AltRouteRounded,
  CloseRounded,
  EditNoteRounded,
  MyLocationRounded,
} from '@mui/icons-material'
import {
  Box,
  Button,
  Chip,
  IconButton,
  Stack,
  TextField,
  Tooltip,
  Typography,
} from '@mui/material'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import {
  BaseEmpty,
  BasePage,
  BaseSearchBox,
  VirtualList,
  type VirtualListHandle,
} from '@/components/base'
import { ScrollTopButton } from '@/components/layout/scroll-top-button'
import { RulesEditorViewer } from '@/components/profile/rules-editor-viewer'
import { ProviderButton } from '@/components/rule/provider-button'
import RuleItem from '@/components/rule/rule-item'
import { useClash } from '@/hooks/use-clash'
import { useProfiles } from '@/hooks/use-profiles'
import { useVisibility } from '@/hooks/use-visibility'
import { useAppRefreshers, useRulesData } from '@/providers/app-data-context'
import { getProxyView } from '@/services/cmds'
import {
  simulateRouteMatch,
  type RouteMatchResult,
  type RuleGroupSummary,
} from '@/utils/rule-matcher'

const RulesPage = () => {
  const { t } = useTranslation()
  const { rules = [] } = useRulesData()
  const { refreshRules, refreshRuleProviders } = useAppRefreshers()
  const { clash } = useClash()
  const { profiles } = useProfiles()
  const [match, setMatch] = useState(() => (_: string) => true)
  const virtuosoRef = useRef<VirtualListHandle>(null)
  const [showScrollTop, setShowScrollTop] = useState(false)
  const pageVisible = useVisibility()

  const [testerOpen, setTesterOpen] = useState(false)
  const [testInput, setTestInput] = useState('')
  const [testResult, setTestResult] = useState<RouteMatchResult | null>(null)
  const [highlightedLineNo, setHighlightedLineNo] = useState<number | null>(
    null,
  )
  const [customRulesOpen, setCustomRulesOpen] = useState(false)

  const currentProfile = useMemo(
    () =>
      profiles?.items?.find((item) => item?.uid && item.uid === profiles.current) ??
      null,
    [profiles],
  )
  const currentRulesUid = currentProfile?.option?.rules ?? ''

  // 在组件挂载时和页面获得焦点时刷新规则数据
  useEffect(() => {
    refreshRules()
    refreshRuleProviders()

    if (pageVisible) {
      refreshRules()
      refreshRuleProviders()
    }
  }, [refreshRules, refreshRuleProviders, pageVisible])

  const filteredRules = useMemo(() => {
    const rulesWithLineNo = rules.map((item, index) => ({
      ...item,
      // UI-only derived data; keep app context/SWR data immutable
      lineNo: index + 1,
    }))

    return rulesWithLineNo.filter((item) => match(item.payload ?? ''))
  }, [rules, match])

  const handleScroll = useCallback((e: Event) => {
    setShowScrollTop((e.target as HTMLElement).scrollTop > 100)
  }, [])

  const scrollToTop = () => {
    virtuosoRef.current?.scrollTo({ top: 0, behavior: 'smooth' })
  }

  const runRouteTest = useCallback(async () => {
    const query = testInput.trim()
    if (!query) {
      setTestResult(null)
      setHighlightedLineNo(null)
      return
    }
    let groups: RuleGroupSummary[] = []
    try {
      const view = await getProxyView()
      groups = [
        ...(view.global ? [{ name: view.global.name, now: view.global.now }] : []),
        ...view.groups.map((g) => ({ name: g.name, now: g.now })),
      ]
    } catch {
      // Fallback to rule policy without live group expansion
    }

    const result = simulateRouteMatch({
      input: query,
      rules,
      mode: clash?.mode,
      groups,
    })
    setTestResult(result)
    setHighlightedLineNo(result?.lineNo ?? null)
  }, [testInput, rules, clash?.mode])

  const locateMatchedRule = useCallback(() => {
    if (!testResult?.lineNo) return
    const idx = filteredRules.findIndex((r) => r.lineNo === testResult.lineNo)
    if (idx !== -1) {
      setHighlightedLineNo(testResult.lineNo)
      virtuosoRef.current?.scrollToIndex(idx, {
        align: 'center',
        behavior: 'smooth',
      })
    }
  }, [filteredRules, testResult])

  return (
    <BasePage
      full
      title={t('rules.page.title')}
      contentStyle={{
        height: '100%',
        display: 'flex',
        flexDirection: 'column',
        overflow: 'auto',
      }}
      header={
        <Box sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
          <Button
            size="small"
            variant={testerOpen ? 'contained' : 'outlined'}
            startIcon={<AltRouteRounded fontSize="small" />}
            onClick={() => setTesterOpen((prev) => !prev)}
            sx={{ textTransform: 'none', borderRadius: '999px' }}
          >
            {t('rules.page.tester.toggle')}
          </Button>
          {currentRulesUid && (
            <Tooltip title={t('rules.page.actions.customRulesTooltip')}>
              <Button
                size="small"
                variant="outlined"
                startIcon={<EditNoteRounded fontSize="small" />}
                onClick={() => setCustomRulesOpen(true)}
                sx={{ textTransform: 'none', borderRadius: '999px' }}
              >
                {t('rules.page.actions.customRules')}
              </Button>
            </Tooltip>
          )}
          <ProviderButton />
        </Box>
      }
    >
      <Box
        sx={{
          pt: 1,
          mb: 0.5,
          mx: '10px',
          height: '36px',
          display: 'flex',
          alignItems: 'center',
        }}
      >
        <BaseSearchBox onSearch={(match) => setMatch(() => match)} />
      </Box>

      {testerOpen && (
        <Box
          sx={{
            mx: '10px',
            mb: 1,
            p: 1.25,
            borderRadius: 'var(--cv-r-md)',
            border: '1px solid var(--divider-color)',
            bgcolor: 'action.hover',
          }}
        >
          <Stack direction="row" spacing={1} sx={{ alignItems: 'center' }}>
            <TextField
              size="small"
              fullWidth
              value={testInput}
              onChange={(e) => setTestInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                  e.preventDefault()
                  void runRouteTest()
                }
              }}
              placeholder={t('rules.page.tester.placeholder')}
            />
            <Button
              size="small"
              variant="contained"
              onClick={() => void runRouteTest()}
              disabled={!testInput.trim()}
              sx={{ flexShrink: 0, height: 36 }}
            >
              {t('rules.page.tester.run')}
            </Button>
            <IconButton
              size="small"
              onClick={() => {
                setTesterOpen(false)
                setHighlightedLineNo(null)
              }}
            >
              <CloseRounded fontSize="small" />
            </IconButton>
          </Stack>

          {testResult && (
            <Box
              sx={{
                mt: 1,
                display: 'flex',
                flexWrap: 'wrap',
                alignItems: 'center',
                gap: 1,
                userSelect: 'text',
              }}
            >
              <Chip
                size="small"
                color={
                  testResult.mode === 'direct'
                    ? 'default'
                    : testResult.mode === 'global'
                      ? 'warning'
                      : 'primary'
                }
                label={t(`rules.page.tester.mode.${testResult.mode}`)}
              />
              <Typography variant="body2" sx={{ fontWeight: 600 }}>
                {testResult.chain.join(' → ')}
              </Typography>
              {testResult.lineNo !== null && (
                <Chip
                  size="small"
                  variant="outlined"
                  label={`#${testResult.lineNo} ${testResult.ruleType}${testResult.rulePayload ? `, ${testResult.rulePayload}` : ''}`}
                />
              )}
              {testResult.lineNo !== null &&
                filteredRules.some((r) => r.lineNo === testResult.lineNo) && (
                  <Button
                    size="small"
                    variant="text"
                    startIcon={<MyLocationRounded fontSize="small" />}
                    onClick={locateMatchedRule}
                    sx={{ ml: 'auto', minWidth: 0, py: 0 }}
                  >
                    {t('rules.page.tester.locate')}
                  </Button>
                )}
              {testResult.skippedDynamicCount > 0 && (
                <Typography
                  variant="caption"
                  color="text.secondary"
                  sx={{ width: '100%' }}
                >
                  {t('rules.page.tester.dynamicNote', {
                    count: testResult.skippedDynamicCount,
                  })}
                </Typography>
              )}
            </Box>
          )}
        </Box>
      )}

      {filteredRules && filteredRules.length > 0 ? (
        <>
          <VirtualList
            ref={virtuosoRef}
            count={filteredRules.length}
            estimateSize={40}
            renderItem={(i) => (
              <RuleItem
                value={filteredRules[i]}
                highlighted={filteredRules[i].lineNo === highlightedLineNo}
              />
            )}
            style={{ flex: 1 }}
            onScroll={handleScroll}
          />
          <ScrollTopButton onClick={scrollToTop} show={showScrollTop} />
        </>
      ) : (
        <BaseEmpty />
      )}

      {customRulesOpen && currentProfile?.uid && currentRulesUid && (
        <RulesEditorViewer
          groupsUid={currentProfile.option?.groups ?? ''}
          mergeUid={currentProfile.option?.merge ?? ''}
          profileUid={currentProfile.uid}
          property={currentRulesUid}
          open={true}
          onSave={() => {
            refreshRules()
          }}
          onClose={() => setCustomRulesOpen(false)}
        />
      )}
    </BasePage>
  )
}

export default RulesPage
