import * as React from 'react'
import * as RechartsPrimitive from 'recharts'
import { cn } from '@/lib/utils'

/**
 * shadcn chart 封装（Recharts 3）：ChartContainer 注入 --color-* 主题变量，
 * ChartTooltip/ChartLegend 提供统一外观。formatter 同时兼容 Recharts 的
 * [value, name] 元组与直接返回 JSX 两种写法。
 */

const THEMES = { light: '', dark: '.dark' } as const

export type ChartConfig = {
  [key: string]: {
    label?: React.ReactNode
    icon?: React.ComponentType
  } & (
    | { color?: string; theme?: never }
    | { color?: never; theme: Record<keyof typeof THEMES, string> }
  )
}

type ChartContextValue = { config: ChartConfig }

const ChartContext = React.createContext<ChartContextValue | null>(null)

export function useChart() {
  const context = React.useContext(ChartContext)
  if (!context) throw new Error('useChart 必须在 <ChartContainer> 内使用')
  return context
}

export const ChartContainer = React.forwardRef<
  HTMLDivElement,
  React.ComponentProps<'div'> & {
    config: ChartConfig
    children: React.ReactNode
  }
>(({ id, className, children, config, ...props }, ref) => {
  const uniqueId = React.useId()
  const chartId = `chart-${id || uniqueId.replace(/:/g, '')}`
  return (
    <ChartContext.Provider value={{ config }}>
      <div
        ref={ref}
        data-chart={chartId}
        className={cn(
          'flex aspect-video justify-center text-xs [&_.recharts-curve.recharts-tooltip-cursor]:stroke-border [&_.recharts-layer]:outline-hidden [&_.recharts-surface]:outline-hidden',
          className,
        )}
        {...props}
      >
        <ChartStyle id={chartId} config={config} />
        <RechartsPrimitive.ResponsiveContainer>{children}</RechartsPrimitive.ResponsiveContainer>
      </div>
    </ChartContext.Provider>
  )
})
ChartContainer.displayName = 'ChartContainer'

function ChartStyle({ id, config }: { id: string; config: ChartConfig }) {
  const colorConfig = Object.entries(config).filter(([, item]) => item.color || item.theme)
  if (colorConfig.length === 0) return null
  return (
    <style
      dangerouslySetInnerHTML={{
        __html: Object.entries(THEMES)
          .map(([theme, prefix]) => {
            const vars = colorConfig
              .map(([key, item]) => {
                const color = item.theme?.[theme as keyof typeof item.theme] ?? item.color
                return color ? `--color-${key}: ${color};` : null
              })
              .filter(Boolean)
              .join('')
            return `${prefix} [data-chart=${id}] {${vars}}`
          })
          .join('\n'),
      }}
    />
  )
}

export const ChartTooltip = RechartsPrimitive.Tooltip

type ChartPayloadEntry = {
  name?: string | number
  dataKey?: string | number
  value?: number | string | null
  color?: string
  fill?: string
  stroke?: string
  payload?: Record<string, unknown>
  [key: string]: unknown
}

export type ChartTooltipContentProps = Omit<React.ComponentProps<'div'>, 'color'> & {
  active?: boolean
  payload?: ChartPayloadEntry[]
  label?: React.ReactNode
  indicator?: 'line' | 'dot' | 'dashed'
  hideLabel?: boolean
  hideIndicator?: boolean
  hideZero?: boolean
  labelFormatter?: (label: React.ReactNode, payload: ChartPayloadEntry[]) => React.ReactNode
  formatter?: (
    value: number | string,
    name: string,
    item: ChartPayloadEntry,
    index: number,
    payload: ChartPayloadEntry[],
  ) => React.ReactNode | [React.ReactNode, React.ReactNode]
  color?: string
  nameKey?: string
  labelKey?: string
  labelClassName?: string
}

export function ChartTooltipContent({
  active,
  payload,
  label,
  indicator = 'dot',
  hideLabel = false,
  hideIndicator = false,
  hideZero = false,
  labelFormatter,
  labelClassName,
  formatter,
  color,
  nameKey,
  labelKey,
  className,
}: ChartTooltipContentProps) {
  // 不透传剩余 props：Recharts 3 会把 tooltip 配置（wrapperStyle 等）一并传入，落到 DOM 会报错。
  const { config } = useChart()
  const rows = React.useMemo(() => {
    const list = payload ?? []
    return hideZero ? list.filter((entry) => entry.value != null && Number(entry.value) !== 0) : list
  }, [payload, hideZero])

  const tooltipLabel = React.useMemo(() => {
    if (hideLabel || rows.length === 0) return null
    const [item] = rows
    const key = `${labelKey || item?.dataKey || item?.name || 'value'}`
    const itemConfig = getPayloadConfigFromPayload(config, item, key)
    const value =
      !labelKey && typeof label === 'string'
        ? config[label as keyof typeof config]?.label ?? label
        : itemConfig?.label
    if (labelFormatter) {
      return <div className={cn('font-medium', labelClassName)}>{labelFormatter(value, rows)}</div>
    }
    if (!value) return null
    return <div className={cn('font-medium', labelClassName)}>{value}</div>
  }, [label, labelFormatter, rows, hideLabel, labelClassName, config, labelKey])

  if (!active || rows.length === 0) return null

  const nestLabel = rows.length === 1 && indicator !== 'dot'
  return (
    <div
      className={cn(
        'border-border/50 bg-background grid min-w-[8rem] items-start gap-1.5 rounded-lg border px-2.5 py-1.5 text-xs shadow-xl',
        className,
      )}
    >
      {!nestLabel ? tooltipLabel : null}
      <div className="grid gap-1.5">
        {rows.map((item, index) => {
          const key = `${nameKey || item.name || item.dataKey || 'value'}`
          const itemConfig = getPayloadConfigFromPayload(config, item, key)
          const indicatorColor =
            color || (item.payload?.fill as string | undefined) || item.color || item.stroke
          const formatted =
            formatter && item.value != null && item.name != null
              ? formatter(item.value, String(item.name), item, index, rows)
              : undefined
          if (formatted != null && !Array.isArray(formatted)) {
            return (
              <div className="w-full" key={`${item.dataKey ?? index}`}>
                {formatted}
              </div>
            )
          }
          const [formattedValue, formattedName] = Array.isArray(formatted)
            ? (formatted as [React.ReactNode, React.ReactNode])
            : [undefined, undefined]
          return (
            <div
              key={`${item.dataKey ?? index}`}
              className={cn(
                '[&>svg]:text-muted-foreground flex w-full flex-wrap items-stretch gap-2 [&>svg]:h-2.5 [&>svg]:w-2.5',
                indicator === 'dot' && 'items-center',
              )}
            >
              {itemConfig?.icon ? (
                <itemConfig.icon />
              ) : (
                !hideIndicator && (
                  <div
                    className={cn('shrink-0 rounded-[2px]', {
                      'size-2.5': indicator === 'dot',
                      'w-1': indicator === 'line',
                      'w-0 border-[1.5px] border-dashed bg-transparent': indicator === 'dashed',
                      'my-0.5': nestLabel && indicator === 'dashed',
                    })}
                    style={
                      indicator === 'dashed'
                        ? { borderColor: indicatorColor }
                        : { backgroundColor: indicatorColor }
                    }
                  />
                )
              )}
              <div
                className={cn(
                  'flex flex-1 justify-between leading-none',
                  nestLabel ? 'items-end' : 'items-center',
                )}
              >
                <div className="grid gap-1.5">
                  {nestLabel ? tooltipLabel : null}
                  <span className="text-muted-foreground">
                    {formattedName ?? itemConfig?.label ?? item.name}
                  </span>
                </div>
                {item.value != null && (
                  <span className="text-foreground font-mono font-medium tabular-nums">
                    {formattedValue ??
                      (typeof item.value === 'number' ? item.value.toLocaleString() : item.value)}
                  </span>
                )}
              </div>
            </div>
          )
        })}
      </div>
    </div>
  )
}

export const ChartLegend = RechartsPrimitive.Legend

type ChartLegendEntry = {
  value?: React.ReactNode
  dataKey?: string | number
  color?: string
  type?: string
}

export function ChartLegendContent({
  className,
  hideIcon = false,
  payload,
  verticalAlign = 'bottom',
  nameKey,
}: {
  className?: string
  hideIcon?: boolean
  payload?: ChartLegendEntry[]
  verticalAlign?: 'top' | 'middle' | 'bottom'
  nameKey?: string
}) {
  const { config } = useChart()
  if (!payload?.length) return null
  return (
    <div
      className={cn(
        'flex flex-wrap items-center justify-center gap-x-4 gap-y-1',
        verticalAlign === 'top' ? 'pb-3' : 'pt-3',
        className,
      )}
    >
      {payload.map((item) => {
        const key = `${nameKey || item.dataKey || 'value'}`
        const itemConfig = getPayloadConfigFromPayload(config, item, key)
        return (
          <div
            key={String(item.value)}
            className="[&>svg]:text-muted-foreground flex items-center gap-1.5 [&>svg]:h-3 [&>svg]:w-3"
          >
            {itemConfig?.icon && !hideIcon ? (
              <itemConfig.icon />
            ) : (
              <div
                className="h-2 w-2 shrink-0 rounded-[2px]"
                style={{ backgroundColor: item.color }}
              />
            )}
            {itemConfig?.label ?? item.value}
          </div>
        )
      })}
    </div>
  )
}

function getPayloadConfigFromPayload(config: ChartConfig, payload: unknown, key: string) {
  if (typeof payload !== 'object' || payload === null) return undefined
  const payloadObj = payload as Record<string, unknown>
  const payloadPayload =
    typeof payloadObj.payload === 'object' && payloadObj.payload !== null
      ? (payloadObj.payload as Record<string, unknown>)
      : undefined
  let configKey = key
  if (key in payloadObj && typeof payloadObj[key] === 'string') {
    configKey = payloadObj[key] as string
  } else if (payloadPayload && key in payloadPayload && typeof payloadPayload[key] === 'string') {
    configKey = payloadPayload[key] as string
  }
  return config[configKey] ?? config[key]
}
