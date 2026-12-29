import {
  AppsRounded,
  BlockRounded,
  BoltRounded,
  CloseRounded,
  DeleteForeverRounded,
  InfoOutlined,
  PauseCircleOutlineRounded,
  PlayCircleOutlineRounded,
  PublicRounded,
  TableChartRounded,
  TableRowsRounded,
  ViewColumnRounded,
} from '@mui/icons-material'
import {
  Box,
  Divider,
  Fab,
  IconButton,
  ListItemIcon,
  ListItemText,
  Menu,
  MenuItem,
  Tooltip,
  Typography,
  Zoom,
} from '@mui/material'
import { useLockFn } from 'ahooks'
import {
  useCallback,
  useMemo,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
} from 'react'
import { useTranslation } from 'react-i18next'
import { closeAllConnections, closeConnection } from 'tauri-plugin-mihomo-api'

import {
  BaseEmpty,
  BasePage,
  BaseSearchBox,
  BaseStyledSelect,
  LiquidGlassButton,
  LiquidSegmented,
  type SearchState,
  VirtualList,
} from '@/components/base'
import {
  ConnectionDetail,
  ConnectionDetailRef,
} from '@/components/connection/connection-detail'
import { ConnectionRowItem } from '@/components/connection/connection-row-item'
import {
  getConnectionStartTime,
  useConnectionRowViews,
} from '@/components/connection/connection-row-view'
import { ConnectionTable } from '@/components/connection/connection-table'
import { useConnectionData } from '@/hooks/use-connection-data'
import { useConnectionSetting } from '@/hooks/use-connection-setting'
import { useTrafficData } from '@/hooks/use-traffic-data'
import { useVisibility } from '@/hooks/use-visibility'
import { useAppRefreshers } from '@/providers/app-data-context'
import { mutate } from '@/services/mutate'
import { noticeAction, showNotice } from '@/services/notice-service'
import parseTraffic from '@/utils/parse-traffic'
import {
  applyQuickRule,
  collectMatchingConnectionIds,
  extractHostTarget,
  extractProcessTarget,
  isRuleEditConflict,
  resolvePrimaryProxyGroup,
  undoQuickRule,
  type QuickRuleTarget,
} from '@/utils/quick-rule'

type OrderFunc = (list: IConnectionsItem[]) => IConnectionsItem[]

const ORDER_OPTIONS = [
  {
    id: 'default',
    labelKey: 'connections.components.order.default',
    fn: (list: IConnectionsItem[]) =>
      list.sort(
        (a, b) => getConnectionStartTime(b) - getConnectionStartTime(a),
      ),
  },
  {
    id: 'uploadSpeed',
    labelKey: 'connections.components.order.uploadSpeed',
    fn: (list: IConnectionsItem[]) =>
      list.sort((a, b) => (b.curUpload ?? 0) - (a.curUpload ?? 0)),
  },
  {
    id: 'downloadSpeed',
    labelKey: 'connections.components.order.downloadSpeed',
    fn: (list: IConnectionsItem[]) =>
      list.sort((a, b) => (b.curDownload ?? 0) - (a.curDownload ?? 0)),
  },
] as const

type OrderKey = (typeof ORDER_OPTIONS)[number]['id']

const orderFunctionMap = ORDER_OPTIONS.reduce<Record<OrderKey, OrderFunc>>(
  (acc, option) => {
    acc[option.id] = option.fn
    return acc
  },
  {} as Record<OrderKey, OrderFunc>,
)

const EMPTY_CONNECTIONS: IConnectionsItem[] = []
const ConnectionsTrafficSummary = ({
  pageVisible,
}: {
  pageVisible: boolean
}) => {
  const { t } = useTranslation()
  const {
    response: { data: traffic },
  } = useTrafficData({ enabled: pageVisible })

  return (
    <>
      <Box sx={{ mx: 1 }}>
        {t('shared.labels.downloaded')}:{' '}
        {parseTraffic(traffic?.downTotal || 0).join(' ')}
      </Box>
      <Box sx={{ mx: 1 }}>
        {t('shared.labels.uploaded')}:{' '}
        {parseTraffic(traffic?.upTotal || 0).join(' ')}
      </Box>
    </>
  )
}

const ConnectionsPage = () => {
  const { t } = useTranslation()
  const pageVisible = useVisibility()
  const [match, setMatch] = useState<(input: string) => boolean>(
    () => () => true,
  )
  const [hasSearch, setHasSearch] = useState(false)
  const [curOrderOpt, setCurOrderOpt] = useState<OrderKey>('default')
  const [connectionsType, setConnectionsType] = useState<'active' | 'closed'>(
    'active',
  )
  const [pausedSnapshot, setPausedSnapshot] = useState<{
    activeConnections: IConnectionsItem[]
    closedConnections: IConnectionsItem[]
  } | null>(null)
  const isPaused = pausedSnapshot !== null

  const {
    response: { data: connections },
    clearClosedConnections,
  } = useConnectionData({ enabled: pageVisible })

  const [setting, setSetting] = useConnectionSetting()

  const isTableLayout = setting.layout === 'table'

  const [isColumnManagerOpen, setIsColumnManagerOpen] = useState(false)

  const togglePause = useCallback(() => {
    setPausedSnapshot((prev) =>
      prev
        ? null
        : {
            activeConnections: connections?.activeConnections ?? EMPTY_CONNECTIONS,
            closedConnections: connections?.closedConnections ?? EMPTY_CONNECTIONS,
          },
    )
  }, [connections])

  const effectiveConnections = pausedSnapshot ?? connections

  const selectedConnections =
    connectionsType === 'active'
      ? (effectiveConnections?.activeConnections ?? EMPTY_CONNECTIONS)
      : (effectiveConnections?.closedConnections ?? EMPTY_CONNECTIONS)

  const filterConn = useMemo(() => {
    const orderFunc = orderFunctionMap[curOrderOpt]

    if (isTableLayout && !hasSearch) return selectedConnections
    if (!hasSearch) return orderFunc([...selectedConnections])

    const matchConns = selectedConnections.filter((conn) => {
      const { host, destinationIP, process } = conn.metadata
      return (
        match(host || '') || match(destinationIP || '') || match(process || '')
      )
    })

    return orderFunc ? orderFunc(matchConns) : matchConns
  }, [selectedConnections, isTableLayout, hasSearch, match, curOrderOpt])

  const displayRows = useConnectionRowViews(
    isTableLayout ? EMPTY_CONNECTIONS : filterConn,
  )

  const detailRef = useRef<ConnectionDetailRef>(null!)
  const { refreshRules } = useAppRefreshers()
  const [contextMenu, setContextMenu] = useState<{
    mouseX: number
    mouseY: number
    connection: IConnectionsItem
  } | null>(null)

  const filterConnRef = useRef(filterConn)
  filterConnRef.current = filterConn

  const handleRowContextMenu = useCallback(
    (event: ReactMouseEvent, id: string) => {
      const connection = filterConnRef.current.find((item) => item.id === id)
      if (!connection) return
      setContextMenu({
        mouseX: event.clientX + 2,
        mouseY: event.clientY - 4,
        connection,
      })
    },
    [],
  )

  const closeContextMenu = useCallback(() => {
    setContextMenu(null)
  }, [])

  const handleContextQuickRule = useLockFn(
    async (
      connection: IConnectionsItem,
      target: QuickRuleTarget,
      mode: 'DIRECT' | 'PROXY' | 'REJECT',
    ) => {
      closeContextMenu()
      try {
        const policy =
          mode === 'PROXY' ? await resolvePrimaryProxyGroup() : mode
        const activeList = connections?.activeConnections ?? EMPTY_CONNECTIONS
        const matchingIds =
          connectionsType === 'closed'
            ? []
            : collectMatchingConnectionIds(activeList, target)
        const applied = await applyQuickRule({
          target,
          policy,
          closeConnectionId:
            connectionsType === 'closed' ? undefined : connection.id,
          closeConnectionIds: matchingIds,
        })
        await refreshRules()
        showNotice.success(
          'connections.components.actions.ruleAdded',
          { rule: applied.ruleLine },
          6000,
          noticeAction(
            t('connections.components.actions.undoRule'),
            async () => {
              try {
                await undoQuickRule(applied)
                await refreshRules()
                showNotice.info('connections.components.actions.ruleUndone', {
                  rule: applied.ruleLine,
                })
              } catch (undoErr) {
                if (isRuleEditConflict(undoErr)) {
                  showNotice.error(
                    'connections.components.actions.ruleEditConflict',
                  )
                  return
                }
                showNotice.error(
                  'connections.components.actions.ruleUndoFailed',
                  undoErr,
                )
              }
            },
          ),
        )
      } catch (error: any) {
        if (isRuleEditConflict(error)) {
          showNotice.error('connections.components.actions.ruleEditConflict')
        } else if (error?.message === 'NO_RULES_PROFILE') {
          showNotice.error('connections.components.actions.noRulesProfile')
        } else {
          showNotice.error(
            'connections.components.actions.ruleAddFailed',
            error,
          )
        }
      }
    },
  )

  const contextHostTarget = useMemo(() => {
    if (!contextMenu) return null
    const { host, destinationIP, remoteDestination } =
      contextMenu.connection.metadata
    return extractHostTarget(host || destinationIP || remoteDestination)
  }, [contextMenu])

  const contextProcessTarget = useMemo(() => {
    if (!contextMenu) return null
    return extractProcessTarget(contextMenu.connection.metadata.process)
  }, [contextMenu])

  const selectConnectionsType = useCallback(
    (type: 'active' | 'closed') => {
      if (type === connectionsType) return
      detailRef.current?.close()
      setIsColumnManagerOpen(false)
      setConnectionsType(type)
    },
    [connectionsType],
  )

  const showDetailById = useCallback(
    (id: string) => {
      const connection = filterConnRef.current.find((item) => item.id === id)
      if (connection) {
        detailRef.current?.open(connection, connectionsType === 'closed')
      }
    },
    [connectionsType],
  )

  const onCloseAll = useLockFn(() =>
    mutate(() => closeAllConnections(), {
      id: 'close-all-connections',
      errorNotice: false,
    }),
  )

  const handleSearch = useCallback(
    (match: (content: string) => boolean, state: SearchState) => {
      setMatch(() => match)
      setHasSearch(state.text.length > 0)
    },
    [],
  )
  const hasTableData = filterConn.length > 0

  return (
    <BasePage
      full
      title={
        <span style={{ whiteSpace: 'nowrap' }}>
          {t('connections.page.title')}
        </span>
      }
      contentStyle={{
        height: '100%',
        display: 'flex',
        flexDirection: 'column',
        overflow: 'hidden',
        borderRadius: 'var(--cv-r-md)',
        minHeight: 0,
      }}
      header={
        <Box sx={{ display: 'flex', alignItems: 'center', gap: 2 }}>
          <ConnectionsTrafficSummary pageVisible={pageVisible} />
          <IconButton
            color="inherit"
            size="small"
            onClick={() =>
              setSetting((o) =>
                o?.layout !== 'table'
                  ? { ...o, layout: 'table' }
                  : { ...o, layout: 'list' },
              )
            }
          >
            {isTableLayout ? (
              <TableRowsRounded titleAccess={t('shared.actions.listView')} />
            ) : (
              <TableChartRounded titleAccess={t('shared.actions.tableView')} />
            )}
          </IconButton>
          <LiquidGlassButton
            size="sm"
            variant="prominent"
            onClick={onCloseAll}
          >
            <span style={{ whiteSpace: 'nowrap' }}>
              {t('shared.actions.closeAll')}
            </span>
          </LiquidGlassButton>
        </Box>
      }
    >
      <Box
        sx={{
          pt: 1,
          mb: 0.5,
          mx: '10px',
          minHeight: '36px',
          display: 'flex',
          alignItems: 'center',
          gap: 1,
          userSelect: 'text',
          position: 'sticky',
          top: 0,
          zIndex: 2,
        }}
      >
        <LiquidSegmented
          size="sm"
          style={{ marginRight: 8, flexShrink: 0 }}
          value={connectionsType}
          onChange={(next) => selectConnectionsType(next)}
          options={[
            {
              value: 'active' as const,
              label: `${t('connections.components.actions.active')} ${effectiveConnections?.activeConnections.length ?? 0}`,
            },
            {
              value: 'closed' as const,
              label: `${t('connections.components.actions.closed')} ${effectiveConnections?.closedConnections.length ?? 0}`,
            },
          ]}
        />
        <Tooltip
          title={
            isPaused
              ? t('connections.components.actions.resumeRefresh')
              : t('connections.components.actions.pauseRefresh')
          }
        >
          <IconButton
            size="small"
            color={isPaused ? 'warning' : 'inherit'}
            onClick={togglePause}
            sx={{ flex: '0 0 auto' }}
          >
            {isPaused ? (
              <PlayCircleOutlineRounded fontSize="small" />
            ) : (
              <PauseCircleOutlineRounded fontSize="small" />
            )}
          </IconButton>
        </Tooltip>
        {!isTableLayout && (
          <BaseStyledSelect
            value={curOrderOpt}
            onChange={(e) => setCurOrderOpt(e.target.value as OrderKey)}
          >
            {ORDER_OPTIONS.map((option) => (
              <MenuItem key={option.id} value={option.id}>
                <span style={{ fontSize: 14 }}>{t(option.labelKey)}</span>
              </MenuItem>
            ))}
          </BaseStyledSelect>
        )}
        <Box
          sx={{
            flex: 1,
            display: 'flex',
            alignItems: 'center',
            '& > *': {
              flex: 1,
            },
          }}
        >
          <BaseSearchBox onSearch={handleSearch} />
        </Box>
        {isTableLayout && hasTableData && (
          <Tooltip title={t('connections.components.columnManager.title')}>
            <IconButton
              size="small"
              aria-label={t('connections.components.columnManager.title')}
              onClick={() => setIsColumnManagerOpen(true)}
              sx={{ flex: '0 0 auto' }}
            >
              <ViewColumnRounded fontSize="small" />
            </IconButton>
          </Tooltip>
        )}
      </Box>

      {!hasTableData ? (
        <BaseEmpty />
      ) : isTableLayout ? (
        <ConnectionTable
          connections={filterConn}
          onShowDetail={showDetailById}
          onContextMenu={handleRowContextMenu}
          columnManagerOpen={isColumnManagerOpen}
          onCloseColumnManager={() => setIsColumnManagerOpen(false)}
        />
      ) : (
        <VirtualList
          key={connectionsType}
          count={displayRows.length}
          estimateSize={56}
          renderItem={(i) => (
            <ConnectionRowItem
              row={displayRows[i]}
              closed={connectionsType === 'closed'}
              onShowDetail={showDetailById}
              onContextMenu={handleRowContextMenu}
            />
          )}
          style={{
            flex: 1,
            borderRadius: 'var(--cv-r-md)',
            WebkitOverflowScrolling: 'touch',
            overscrollBehavior: 'contain',
          }}
        />
      )}
      <Menu
        open={contextMenu !== null}
        onClose={closeContextMenu}
        anchorReference="anchorPosition"
        anchorPosition={
          contextMenu !== null
            ? { top: contextMenu.mouseY, left: contextMenu.mouseX }
            : undefined
        }
      >
        {contextMenu && (
          <Box
            sx={{
              px: 1.5,
              py: 0.5,
              maxWidth: 260,
              pointerEvents: 'none',
            }}
          >
            <Typography
              variant="caption"
              noWrap
              sx={{
                display: 'block',
                fontWeight: 600,
                color: 'var(--cv-label-2)',
              }}
            >
              {contextHostTarget?.display ||
                contextProcessTarget?.display ||
                t('connections.components.actions.quickRuleTitle')}
            </Typography>
          </Box>
        )}
        {contextMenu && contextHostTarget && (
          <Divider />
        )}
        {contextMenu && contextHostTarget && (
          <MenuItem
            onClick={() =>
              handleContextQuickRule(
                contextMenu.connection,
                contextHostTarget,
                'DIRECT',
              )
            }
          >
            <ListItemIcon sx={{ minWidth: 28 }}>
              <PublicRounded fontSize="small" />
            </ListItemIcon>
            <ListItemText
              primary={t('connections.components.actions.siteDirect')}
            />
          </MenuItem>
        )}
        {contextMenu && contextHostTarget && (
          <MenuItem
            onClick={() =>
              handleContextQuickRule(
                contextMenu.connection,
                contextHostTarget,
                'PROXY',
              )
            }
          >
            <ListItemIcon sx={{ minWidth: 28 }}>
              <BoltRounded fontSize="small" />
            </ListItemIcon>
            <ListItemText
              primary={t('connections.components.actions.siteProxy')}
            />
          </MenuItem>
        )}
        {contextMenu && contextHostTarget && (
          <MenuItem
            onClick={() =>
              handleContextQuickRule(
                contextMenu.connection,
                contextHostTarget,
                'REJECT',
              )
            }
          >
            <ListItemIcon sx={{ minWidth: 28 }}>
              <BlockRounded fontSize="small" />
            </ListItemIcon>
            <ListItemText
              primary={t('connections.components.actions.siteReject')}
            />
          </MenuItem>
        )}
        {contextMenu && contextProcessTarget && <Divider />}
        {contextMenu && contextProcessTarget && (
          <MenuItem
            onClick={() =>
              handleContextQuickRule(
                contextMenu.connection,
                contextProcessTarget,
                'DIRECT',
              )
            }
          >
            <ListItemIcon sx={{ minWidth: 28 }}>
              <AppsRounded fontSize="small" />
            </ListItemIcon>
            <ListItemText
              primary={`${t('connections.components.actions.appDirect')} (${contextProcessTarget.display})`}
            />
          </MenuItem>
        )}
        {contextMenu && contextProcessTarget && (
          <MenuItem
            onClick={() =>
              handleContextQuickRule(
                contextMenu.connection,
                contextProcessTarget,
                'PROXY',
              )
            }
          >
            <ListItemIcon sx={{ minWidth: 28 }}>
              <BoltRounded fontSize="small" />
            </ListItemIcon>
            <ListItemText
              primary={`${t('connections.components.actions.appProxy')} (${contextProcessTarget.display})`}
            />
          </MenuItem>
        )}
        {contextMenu && <Divider />}
        {contextMenu && (
          <MenuItem
            onClick={() => {
              const id = contextMenu.connection.id
              closeContextMenu()
              showDetailById(id)
            }}
          >
            <ListItemIcon sx={{ minWidth: 28 }}>
              <InfoOutlined fontSize="small" />
            </ListItemIcon>
            <ListItemText
              primary={t('connections.components.actions.viewDetail')}
            />
          </MenuItem>
        )}
        {contextMenu && connectionsType === 'active' && (
          <MenuItem
            onClick={() => {
              const id = contextMenu.connection.id
              closeContextMenu()
              void closeConnection(id)
            }}
          >
            <ListItemIcon sx={{ minWidth: 28 }}>
              <CloseRounded fontSize="small" />
            </ListItemIcon>
            <ListItemText
              primary={t('connections.components.actions.closeConnection')}
            />
          </MenuItem>
        )}
      </Menu>
      <ConnectionDetail ref={detailRef} />
      <Zoom
        in={connectionsType === 'closed' && filterConn.length > 0}
        unmountOnExit
      >
        <Fab
          size="medium"
          variant="extended"
          sx={{
            position: 'absolute',
            right: 16,
            bottom: isTableLayout ? 70 : 16,
          }}
          color="primary"
          onClick={() => clearClosedConnections()}
        >
          <DeleteForeverRounded sx={{ mr: 1 }} fontSize="small" />
          {t('shared.actions.clear')}
        </Fab>
      </Zoom>
    </BasePage>
  )
}

export default ConnectionsPage
