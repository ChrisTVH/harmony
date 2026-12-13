use std::io;

fn main() -> io::Result<()> {
    harmony::serve(
        io::stdin().lock(),
        io::stdout().lock(),
        harmony_websearch::Search::from_environment(),
    )
}
