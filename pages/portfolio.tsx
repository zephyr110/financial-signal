import type { GetServerSideProps } from 'next'

/** 持仓已并入「自选与持仓」的第二个 tab；保留旧入口做跳转。 */
export default function PortfolioRedirect() {
  return null
}

export const getServerSideProps: GetServerSideProps = async (context) => {
  const add = typeof context.query.add === 'string' ? context.query.add.trim() : ''
  return {
    redirect: {
      destination: add
        ? `/watchlist?tab=portfolio&add=${encodeURIComponent(add)}`
        : '/watchlist?tab=portfolio',
      permanent: false,
    },
  }
}
