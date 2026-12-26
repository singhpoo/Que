"""Public smoke tasks. Only local demo state is edited. No form submissions."""
SITES = {
    'selenium': 'https://www.selenium.dev/selenium/web/web-form.html',
    'python': 'https://docs.python.org/3/tutorial/index.html',
    'todo': 'https://demo.playwright.dev/todomvc/',
    'mdn': 'https://developer.mozilla.org/en-US/docs/Web/HTML/Reference/Elements/iframe',
    'w3c': 'https://www.w3.org/WAI/ARIA/apg/patterns/accordion/examples/accordion/',
    'govuk': 'https://www.gov.uk/',
    'playwright': 'https://playwright.dev/docs/intro',
    'wikipedia': 'https://www.wikipedia.org/',
}

LOOKUPS = {
    'govuk': ('Services and information', 'link', 'Driving and transport'),
    'playwright': ('Installation', 'link', 'Writing tests'),
    'python': ('The Python Tutorial', 'link', 'Using the Python Interpreter'),
    'mdn': ('HTML inline frame element', 'link', 'Attributes'),
    'wikipedia': ('Free Encyclopedia', 'searchbox', 'Search Wikipedia'),
}

DYNAMIC = {
    'bootstrap': 'https://getbootstrap.com/docs/5.3/components/modal/',
    'reveal': 'https://www.selenium.dev/selenium/web/dynamic.html',
    'dialog': 'https://www.w3.org/WAI/ARIA/apg/patterns/dialog-modal/examples/dialog/',
    'nested': 'https://the-internet.herokuapp.com/nested_frames',
    'jquery': 'https://jqueryui.com/accordion/',
    'mui': 'https://mui.com/material-ui/react-accordion/',
    'radix': 'https://www.radix-ui.com/primitives/docs/components/dialog',
}
