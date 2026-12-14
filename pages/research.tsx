import type { GetServerSideProps } from 'next'

/** 研究笔记已并入「研究」的第二个 tab；保留旧入口做跳转。 */
export default function ResearchRedirect() {
  return null
}

export const getServerSideProps: GetServerSideProps = async (context) => {
  const edit = typeof context.query.edit === 'string' ? context.query.edit.trim() : ''
  return {
    redirect: {
      destination: edit
        ? `/agent?tab=research&edit=${encodeURIComponent(edit)}`
        : '/agent?tab=research',
      permanent: false,
    },
  }
}
