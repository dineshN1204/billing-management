import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { Field } from '../components/ui'

/**
 * The Field component attaches a native, non-passive wheel listener to number
 * inputs so mouse-wheel scrolling cannot silently change a typed value. That
 * behaviour lives on the DOM node and needs a real browser to exercise, so
 * these static-markup tests only guard that the component still renders the
 * correct input type and props for its callers.
 */
describe('Field', () => {
  it('renders a number input with its numeric type and value preserved', () => {
    const html = renderToStaticMarkup(
      createElement(Field, { label: 'Rate', type: 'number', value: '90', onChange: () => {} }),
    )
    expect(html).toContain('type="number"')
    expect(html).toContain('value="90"')
    expect(html).toContain('Rate')
  })

  it('renders a text input with its type preserved', () => {
    const html = renderToStaticMarkup(
      createElement(Field, { label: 'Name', type: 'text', value: 'x', onChange: () => {} }),
    )
    expect(html).toContain('type="text"')
  })

  it('renders the hint text below the input when provided', () => {
    const html = renderToStaticMarkup(
      createElement(Field, { label: 'Qty', type: 'number', value: '1', hint: 'How many', onChange: () => {} }),
    )
    expect(html).toContain('How many')
  })
})
