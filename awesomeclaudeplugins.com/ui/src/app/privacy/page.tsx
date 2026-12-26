import Link from 'next/link'
import { BASE_URL } from '../../lib/constants.ts'
import { withSiteAlternates } from '../../lib/metadata.ts'

export const metadata = {
  title: 'Privacy',
  description: 'Privacy information for Awesome Claude Plugins.',
  alternates: withSiteAlternates({
    canonical: `${BASE_URL}/privacy`,
  }),
  robots: {
    index: true,
    follow: true,
  },
}

export default function PrivacyPage() {
  return (
    <main className="bg-background min-h-dvh" id="main-content" tabIndex={-1}>
      <article className="text-muted-foreground container mx-auto max-w-3xl px-4 py-8">
        <h1 className="text-foreground mb-6 text-3xl font-bold">Privacy</h1>
        <div className="space-y-5">
          <section>
            <h2 className="text-foreground mb-2 text-xl font-semibold">Catalog data</h2>
            <p>
              Awesome Claude Plugins displays public GitHub repository metadata and plugin marketplace information. Repository details are
              requested from GitHub when you open a repository page.
            </p>
          </section>
          <section>
            <h2 className="text-foreground mb-2 text-xl font-semibold">Analytics</h2>
            <p>
              We use{' '}
              <a
                className="hover:text-foreground underline-offset-4 hover:underline"
                href="https://ahrefs.com/legal/privacy-policy"
                rel="noopener noreferrer"
                target="_blank"
              >
                Ahrefs Web Analytics
              </a>{' '}
              for pageviews, command copies, GitHub clicks, empty searches, sort choices and time-range changes. We do not send your search
              terms.
            </p>
          </section>
          <section>
            <h2 className="text-foreground mb-2 text-xl font-semibold">Browser storage</h2>
            <p>
              We store your theme preference in local storage and your most recent catalog search URL in session storage. Both are
              functional preferences and can be cleared in your browser settings.
            </p>
          </section>
          <section>
            <h2 className="text-foreground mb-2 text-xl font-semibold">Security reports</h2>
            <p>
              Browsers may send a Content Security Policy violation report when a page attempts to load a disallowed resource. We reduce the
              page path to a route template and use it with the violated policy directive to investigate site security.
            </p>
          </section>
          <section>
            <h2 className="text-foreground mb-2 text-xl font-semibold">Performance measurement</h2>
            <p>
              In production, we collect Core Web Vitals measurements (CLS, FCP, INP, LCP and TTFB) with their value, rating and navigation
              type, plus an optional release label. Your browser also sends the path of the page being measured, which we reduce to a route
              template such as /, /browse/[page] or /[owner]/[repo] before recording it, so the owner and repository you opened are never
              stored. These reports do not include your search terms, query parameters, full URLs, or other page content.
            </p>
          </section>
          <section>
            <h2 className="text-foreground mb-2 text-xl font-semibold">Contact</h2>
            <p>
              Report a security issue through the{' '}
              <Link className="hover:text-foreground underline-offset-4 hover:underline" href="/.well-known/security.txt">
                security contact policy
              </Link>
              .
            </p>
          </section>
        </div>
      </article>
    </main>
  )
}
