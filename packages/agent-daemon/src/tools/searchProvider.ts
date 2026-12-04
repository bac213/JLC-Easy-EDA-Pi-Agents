export interface WebSearchResult {
  title: string;
  url: string;
  snippet: string;
}

export interface SearchProvider {
  name: string;
  search(query: string, limit?: number): Promise<WebSearchResult[]>;
}

/**
 * Pluggable search provider factory.
 * Configure via environment variables:
 *   EDA_SEARCH_PROVIDER = tavily | brave | searxng
 *   TAVILY_API_KEY / BRAVE_API_KEY / SEARXNG_URL
 */
export function createSearchProvider(): SearchProvider {
  const provider = (process.env.EDA_SEARCH_PROVIDER ?? 'tavily').toLowerCase();

  if (provider === 'searxng' && process.env.SEARXNG_URL) {
    const baseUrl = process.env.SEARXNG_URL.replace(/\/$/, '');
    return {
      name: 'searxng',
      async search(query, limit = 5) {
        const res = await fetch(
          `${baseUrl}/search?q=${encodeURIComponent(query)}&format=json`,
        );
        if (!res.ok) throw new Error(`SearXNG HTTP ${res.status}`);
        const json = (await res.json()) as {
          results?: Array<{ title?: string; url?: string; content?: string }>;
        };
        return (json.results ?? []).slice(0, limit).map((r) => ({
          title: r.title ?? '',
          url: r.url ?? '',
          snippet: r.content ?? '',
        }));
      },
    };
  }

  if (provider === 'tavily' && process.env.TAVILY_API_KEY) {
    const apiKey = process.env.TAVILY_API_KEY;
    return {
      name: 'tavily',
      async search(query, limit = 5) {
        const res = await fetch('https://api.tavily.com/search', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ api_key: apiKey, query, max_results: limit }),
        });
        if (!res.ok) throw new Error(`Tavily HTTP ${res.status}`);
        const json = (await res.json()) as {
          results?: Array<{ title?: string; url?: string; content?: string }>;
        };
        return (json.results ?? []).map((r) => ({
          title: r.title ?? '',
          url: r.url ?? '',
          snippet: r.content ?? '',
        }));
      },
    };
  }

  return {
    name: 'unconfigured',
    async search(query) {
      return [
        {
          title: '未配置联网搜索 Provider',
          url: '',
          snippet: `请在环境变量中配置 EDA_SEARCH_PROVIDER 与对应 API Key（查询词：${query}）。`,
        },
      ];
    },
  };
}
