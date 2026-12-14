import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { PaperSetup } from '@/components/paper/paper-setup'

function renderSetup(review = false) {
  const onChanged = vi.fn().mockResolvedValue(undefined)
  render(<PaperSetup onChanged={onChanged} review={review} />)
  return { onChanged }
}

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('PaperSetup 四步引导', () => {
  it('本金不合法时不能前进，修改后可以进入授权说明', () => {
    renderSetup()
    expect(screen.getByRole('heading', { name: '四步启动投资经理' })).toBeInTheDocument()

    const cashInput = screen.getByLabelText('自定义金额（元）')
    fireEvent.change(cashInput, { target: { value: '500' } })
    expect(screen.getByText(/¥10,000 至 ¥10,000,000/)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /下一步/ })).toBeDisabled()

    fireEvent.change(cashInput, { target: { value: '500000' } })
    const next = screen.getByRole('button', { name: /下一步/ })
    expect(next).toBeEnabled()
    fireEvent.click(next)

    expect(screen.getByText('开始即授权')).toBeInTheDocument()
    expect(screen.getByText('风控先于收益')).toBeInTheDocument()
  })

  it('说明步骤可跳过直达确认，未勾选授权时不能启动', () => {
    renderSetup()
    fireEvent.click(screen.getByRole('button', { name: /下一步/ }))
    fireEvent.click(screen.getByRole('button', { name: /跳过说明/ }))

    expect(screen.getByText('虚拟本金')).toBeInTheDocument()
    expect(screen.getByText('¥200,000.00')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '确认授权并启动' })).toBeDisabled()
    expect(screen.getByRole('checkbox')).not.toBeChecked()
  })

  it('提交本金、名称与所选风险档位，成功后刷新页面数据', async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, json: async () => ({}) })
    vi.stubGlobal('fetch', fetchMock)
    const { onChanged } = renderSetup()

    fireEvent.change(screen.getByLabelText('自定义金额（元）'), { target: { value: '350000' } })
    fireEvent.click(screen.getByRole('button', { name: /下一步/ }))
    fireEvent.click(screen.getByRole('button', { name: /下一步/ }))

    expect(screen.getByText(/单日最多 3 笔委托/)).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: /保守/ }))
    fireEvent.click(screen.getByRole('button', { name: /下一步/ }))

    expect(screen.getByText('保守')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('checkbox'))
    const submit = screen.getByRole('button', { name: '确认授权并启动' })
    expect(submit).toBeEnabled()
    fireEvent.click(submit)

    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1))
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit]
    expect(url).toBe('/api/paper/experiments')
    expect(JSON.parse(String(init.body))).toEqual({
      name: '虚拟投资经理',
      initialCashCents: 35_000_000,
      riskTier: 'conservative',
      consentVersion: 'paper-consent-v1',
    })
    await waitFor(() => expect(onChanged).toHaveBeenCalledTimes(1))
  })

  it('重看模式可自由切换步骤，确认页只返回不提交', () => {
    renderSetup(true)
    expect(screen.getByRole('heading', { name: '四步了解投资经理' })).toBeInTheDocument()
    expect(screen.getByRole('link', { name: '返回投资经理' })).toHaveAttribute('href', '/paper')

    fireEvent.click(screen.getByRole('button', { name: /风险档位/ }))
    expect(screen.getByText(/单日最多 2 笔委托/)).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: /确认启动/ }))
    expect(screen.queryByRole('checkbox')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '确认授权并启动' })).not.toBeInTheDocument()
    expect(screen.getAllByRole('link', { name: '返回投资经理' })).toHaveLength(2)
  })
})
